/** Search GitHub, inspect DSH bundle packages, and generate a format-1 plugin market index. */
import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import semver from 'semver'
import { normalizeConfig } from './config.mjs'
import { GitHubClient } from './github.mjs'
import { authorName, dshRange, isBundle, isPrivate, keywordsOf, releaseTag } from './manifest.mjs'
import { HttpError, httpUrl, isPlainObject, mapLimit, nonEmptyString } from './util.mjs'

const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org/'
const VALIDATION_URL = 'https://index.invalid/index.json'
const PER_PAGE = 100
const MAX_TREE_DEPTH = 3
const SKIPPED_DIRECTORIES = new Set([
  'node_modules', 'test', 'tests', 'fixtures', 'examples', 'example', 'dist', 'build', 'coverage',
  '.git', '.github', 'docs', 'website',
])
const ICON_TYPES = new Map([
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
])
const PATH_SEGMENT = /^[A-Za-z0-9._@+-]+$/u
const TOPIC_ID = /^[a-z0-9][a-z0-9-]*$/u
const METRIC_DECLARATIONS = {
  github_stars: { title: { en: 'GitHub stars', zh: 'GitHub 星标数' }, order: 'desc' },
  npm_weekly_downloads: { title: { en: 'npm weekly downloads', zh: 'npm 周下载量' }, order: 'desc' },
}

/** Whether a plugin directory can be written to `repository.directory` and `source.path`. */
function validDirectory(directory) {
  return directory === undefined
    || directory === ''
    || directory.split('/').every(segment => segment !== '.' && segment !== '..' && PATH_SEGMENT.test(segment))
}

/** A safe 40-hex commit SHA, or undefined. */
function commitSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value) ? value : undefined
}

/** Commit time in Unix seconds from a GitHub commit object, 0 when unavailable. */
function commitTime(commit) {
  const date = commit?.commit?.committer?.date ?? commit?.commit?.author?.date
  const ms = typeof date === 'string' ? Date.parse(date) : NaN
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0
}

function normalizeCandidate(item, extra) {
  return {
    full_name: item.full_name,
    default_branch: typeof item.default_branch === 'string' && item.default_branch !== '' ? item.default_branch : undefined,
    stargazers_count: Number.isSafeInteger(item.stargazers_count) && item.stargazers_count >= 0 ? item.stargazers_count : undefined,
    topics: Array.isArray(item.topics) ? item.topics.filter(topic => typeof topic === 'string') : [],
    archived: item.archived === true,
    fork: item.fork === true,
    extra,
  }
}

/**
 * Search all configured queries and return the deduplicated candidate repositories, highest stars first.
 * @returns {Promise<{ candidates: object[], searchErrors: string[], searchQueries: number }>}
 */
async function collectCandidates(config, client, warnings) {
  const candidates = new Map()
  const excluded = new Set(config.excludeRepos.map(name => name.toLowerCase()))
  const searchErrors = []
  const add = (item, extra) => {
    if (!isPlainObject(item) || typeof item.full_name !== 'string') return
    const key = item.full_name.toLowerCase()
    if (candidates.has(key) || excluded.has(key)) return
    if (!extra) {
      if (!config.includeForks && item.fork === true) return
      if (!config.includeArchived && item.archived === true) return
      if (item.disabled === true) return
      if (typeof item.stargazers_count === 'number' && item.stargazers_count < config.minStars) return
    }
    candidates.set(key, normalizeCandidate(item, extra))
  }

  let attempted = 0
  let succeeded = 0
  for (const query of config.queries) {
    for (let page = 1; page <= config.pagesPerQuery; page++) {
      attempted++
      let result
      try {
        result = await client.searchRepositories(query, {
          page,
          perPage: PER_PAGE,
          sort: config.searchSort,
          order: config.searchOrder,
        })
        succeeded++
      } catch (error) {
        const message = `search "${query}" page ${page}: ${error.message}`
        searchErrors.push(message)
        warnings.push(message)
        break
      }
      const items = Array.isArray(result?.items) ? result.items : []
      for (const item of items) add(item, false)
      if (items.length < PER_PAGE) break
    }
  }
  if (attempted > 0 && succeeded === 0) {
    throw new Error(`every GitHub search request failed; first error: ${searchErrors[0] ?? 'unknown'}`)
  }

  for (const fullName of config.extraRepos) {
    const key = fullName.toLowerCase()
    if (excluded.has(key)) continue
    if (candidates.has(key)) {
      candidates.get(key).extra = true
      continue
    }
    try {
      const item = await client.getRepository(fullName)
      if (isPlainObject(item) && typeof item.full_name === 'string') add(item, true)
    } catch (error) {
      throw new Error(`cannot load extraRepos ${fullName}: ${error.message}`)
    }
  }

  const all = [...candidates.values()]
  const extras = all.filter(candidate => candidate.extra)
  const searched = all.filter(candidate => !candidate.extra)
  searched.sort((left, right) => (right.stargazers_count ?? 0) - (left.stargazers_count ?? 0)
    || left.full_name.localeCompare(right.full_name))
  const limited = searched.slice(0, config.maxRepos === 0 ? searched.length : config.maxRepos)
  const merged = [...limited, ...extras]
    .sort((left, right) => (right.stargazers_count ?? 0) - (left.stargazers_count ?? 0)
      || left.full_name.localeCompare(right.full_name))
  return { candidates: merged, searchErrors, searchQueries: config.queries.length }
}

/** Read and parse a package.json at `ref`; null when it is absent or unusable. */
async function readManifest(client, fullName, ref, packagePath, warn) {
  const file = packagePath === '' ? 'package.json' : `${packagePath}/package.json`
  let text
  try {
    text = await client.fetchRawText(fullName, ref, file)
  } catch (error) {
    warn(`${fullName}@${ref}: package.json could not be read: ${error.message}`)
    return null
  }
  if (text === null) return null
  try {
    const value = JSON.parse(text)
    return isPlainObject(value) ? value : null
  } catch (error) {
    warn(`${fullName}@${ref}: ${file} is not valid JSON: ${error.message}`)
    return null
  }
}

/**
 * Find DSH bundle packages on a repository's default branch.
 * Root bundle wins; otherwise workspace-ish subdirectories up to 3 levels are scanned.
 * @returns {Promise<{ branch: string, manifests: { path: string, manifest: object }[] }>}
 */
async function discoverManifests(candidate, config, client, warn) {
  const fullName = candidate.full_name
  let branch = candidate.default_branch
  if (branch === undefined) {
    try {
      const repository = await client.getRepository(fullName)
      branch = typeof repository?.default_branch === 'string' ? repository.default_branch : undefined
    } catch (error) {
      throw new Error(`cannot read repository metadata: ${error.message}`)
    }
  }
  branch = branch ?? 'main'

  const root = await readManifest(client, fullName, branch, '', warn)
  if (root !== null && isBundle(root)) {
    return { branch, manifests: isPrivate(root) ? [] : [{ path: '', manifest: root }] }
  }
  if (!config.includeMonorepos) return { branch, manifests: [] }

  let tree
  try {
    tree = await client.getTree(fullName, branch)
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return { branch, manifests: [] }
    throw new Error(`cannot read repository tree: ${error.message}`)
  }
  if (tree?.truncated === true) warn(`${fullName}: repository tree is truncated; some packages may be missed`)
  if (!Array.isArray(tree?.tree)) return { branch, manifests: [] }

  const directories = []
  for (const entry of tree.tree) {
    if (entry?.type !== undefined && entry.type !== 'blob') continue
    if (typeof entry?.path !== 'string') continue
    const match = /^(?:[^/]+\/){1,3}package\.json$/u.exec(entry.path)
    if (match === null) continue
    const directory = entry.path.slice(0, -'/package.json'.length)
    const segments = directory.split('/')
    if (segments.length > MAX_TREE_DEPTH) continue
    if (segments.some(segment => segment === '' || segment.startsWith('.') || SKIPPED_DIRECTORIES.has(segment))) continue
    directories.push(directory)
  }
  directories.sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right))
  const limited = config.maxManifestsPerRepo > 0 ? directories.slice(0, config.maxManifestsPerRepo) : directories

  const manifests = []
  for (const directory of limited) {
    const manifest = await readManifest(client, fullName, branch, directory, warn)
    if (manifest !== null && isBundle(manifest) && !isPrivate(manifest)) manifests.push({ path: directory, manifest })
  }
  return { branch, manifests }
}

/** Build one validated version record, or undefined when the manifest cannot be listed. */
function makeRelease(manifest, version, publishTimestamp, source, label, warn) {
  if (typeof version !== 'string' || semver.valid(version) !== version) {
    warn(`${label}: version ${JSON.stringify(version)} is not exact SemVer; skipped`)
    return undefined
  }
  if (!Number.isSafeInteger(publishTimestamp) || publishTimestamp < 0 || publishTimestamp >= 1e11) {
    warn(`${label}: publish timestamp ${publishTimestamp} is invalid; skipped`)
    return undefined
  }
  const range = dshRange(manifest)
  if (range instanceof Error) {
    warn(`${label}: ${range.message}; skipped`)
    return undefined
  }
  return {
    version,
    publishTimestamp,
    source,
    ...range === undefined ? {} : { engines: { dsh: range } },
  }
}

/** Request a package packument from the configured npm registry. */
async function fetchPackument(name, config) {
  const encoded = name.split('/').map(part => encodeURIComponent(part)).join('%2F')
  const url = `${config.registry}${encoded}`
  let response
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-github-plugin-index' },
      signal: AbortSignal.timeout(config.timeoutMs),
    })
  } catch (error) {
    return { error: new Error(`npm registry request failed: ${error?.cause?.message ?? error.message}`) }
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {})
    return {}
  }
  if (!response.ok) {
    let body = ''
    try {
      body = (await response.text()).slice(0, 300)
    } catch {
      // Status enough.
    }
    return { error: new Error(`npm registry HTTP ${response.status}${body === '' ? '' : `: ${body}`}`) }
  }
  try {
    return { packument: await response.json() }
  } catch (error) {
    return { error: new Error(`npm registry returned invalid JSON: ${error.message}`) }
  }
}

/** All bundle versions published to npm for one package. */
function npmReleases(packument, name, config, label, warn) {
  const versions = isPlainObject(packument?.versions) ? packument.versions : {}
  const times = isPlainObject(packument?.time) ? packument.time : {}
  const publicRegistry = config.registry === PUBLIC_NPM_REGISTRY
  const source = { type: 'npm', ...publicRegistry ? {} : { registry: config.registry } }
  const found = new Map()
  for (const [version, manifest] of Object.entries(versions)) {
    if (!isPlainObject(manifest)) continue
    if (typeof version !== 'string' || semver.valid(version) !== version) continue
    if (typeof manifest.deprecated === 'string' && manifest.deprecated !== '') continue
    if (isPrivate(manifest) || !isBundle(manifest)) continue
    const published = times[version]
    if (typeof published !== 'string') {
      warn(`${label}@${version}: npm publish time is missing; skipped`)
      continue
    }
    const timestamp = Math.floor(Date.parse(published) / 1000)
    if (!Number.isFinite(timestamp)) {
      warn(`${label}@${version}: npm publish time is invalid; skipped`)
      continue
    }
    const release = makeRelease(manifest, version, timestamp, source, `${label}@${version}`, warn)
    if (release !== undefined && !found.has(version)) found.set(version, release)
  }
  return [...found.values()].sort((left, right) => semver.rcompare(left.version, right.version))
}

/** Read icon bytes and return either an inline data URL or a file path relative to index.json. */
async function readIcon(client, fullName, ref, packagePath, manifest, config, label, warn) {
  const candidates = []
  if (typeof manifest.icon === 'string' && manifest.icon.trim() !== '' && !/^[A-Za-z][A-Za-z\d+.-]*:/u.test(manifest.icon)) {
    const relative = posix.normalize(manifest.icon.trim().replace(/^\.\//u, ''))
    if (relative !== '.' && relative !== '..' && !relative.startsWith('../') && !relative.startsWith('/')) {
      const path = packagePath === '' ? relative : `${packagePath}/${relative}`
      candidates.push({ path, ext: posix.extname(relative).toLowerCase() })
    }
  }
  for (const name of ['icon.svg', 'icon.png', 'icon.webp']) {
    const path = packagePath === '' ? name : `${packagePath}/${name}`
    if (!candidates.some(candidate => candidate.path === path)) candidates.push({ path, ext: posix.extname(name) })
  }
  for (const candidate of candidates) {
    const type = ICON_TYPES.get(candidate.ext)
    if (type === undefined) continue
    let bytes
    try {
      bytes = await client.fetchRaw(fullName, ref, candidate.path)
    } catch (error) {
      warn(`${label}: icon ${candidate.path} could not be read: ${error.message}`)
      return undefined
    }
    if (bytes === null || bytes.length === 0) continue
    if (bytes.length > config.maxIconBytes) {
      warn(`${label}: icon ${candidate.path} exceeds ${config.maxIconBytes} bytes; omitted`)
      return undefined
    }
    if (bytes.length <= config.inlineIconBytes) {
      return { icon: `data:${type};base64,${bytes.toString('base64')}` }
    }
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    const path = `icons/${hash}${candidate.ext}`
    return { icon: path, file: { path, bytes } }
  }
  return undefined
}

/** Display fields come from the package manifest on the repository's default branch. */
async function readDisplay(client, candidate, ref, packagePath, manifest, config, label, warn) {
  const name = nonEmptyString(manifest.name)
  const directory = validDirectory(packagePath) ? packagePath : undefined
  const icon = await readIcon(client, candidate.full_name, ref, packagePath, manifest, config, label, warn)
  const description = nonEmptyString(manifest.description)
  const author = authorName(manifest.author)
  const homepage = httpUrl(manifest.homepage)
  return {
    display: {
      name,
      title: name,
      ...description === undefined ? {} : { description },
      ...icon === undefined ? {} : { icon: icon.icon },
      ...author === undefined ? {} : { author },
      ...homepage === undefined ? {} : { homepage },
      repository: {
        url: `https://github.com/${candidate.full_name}`,
        ...directory === undefined || directory === '' ? {} : { directory },
      },
      metadata: { keywords: keywordsOf(manifest) ?? [] },
    },
    iconFile: icon?.file,
  }
}

/** Read git-sourced versions (release tags and the default branch HEAD) for a package. */
async function gitReleases(candidate, branch, packagePath, headManifest, name, client, config, label, warn) {
  if (!validDirectory(packagePath)) {
    warn(`${label}: package directory cannot be a git source path; skipped git versions`)
    return []
  }
  const sourceUrl = `https://github.com/${candidate.full_name}`
  const gitSource = (sha) => ({
    type: 'git',
    url: sourceUrl,
    commit: sha,
    ...packagePath === '' ? {} : { path: packagePath },
  })

  const head = await client.getCommit(candidate.full_name, branch)
  const headSha = commitSha(head?.sha)
  if (headSha === undefined) throw new Error('cannot resolve the default branch commit SHA')
  const releases = []
  if (typeof headManifest.version === 'string' && semver.valid(headManifest.version) === headManifest.version) {
    const release = makeRelease(headManifest, headManifest.version, commitTime(head), gitSource(headSha), `${label}@${headManifest.version}`, warn)
    if (release !== undefined) releases.push({ ...release, rank: 2 })
  }

  if (config.maxTagsPerPackage > 0) {
    let tags = []
    try {
      const listed = await client.listTags(candidate.full_name)
      tags = Array.isArray(listed) ? listed : []
    } catch (error) {
      warn(`${label}: cannot list tags: ${error.message}`)
    }
    const matching = []
    for (const tag of tags) {
      if (typeof tag?.name !== 'string') continue
      const parsed = releaseTag(tag.name)
      if (parsed === undefined) continue
      if (parsed.name !== undefined && parsed.name !== name) continue
      matching.push({ tag: tag.name, version: parsed.version, name: parsed.name })
    }
    matching.sort((left, right) => semver.rcompare(left.version, right.version) || left.tag.localeCompare(right.tag))
    const seenTags = new Set()
    let checked = 0
    for (const entry of matching) {
      if (checked >= config.maxTagsPerPackage) break
      if (seenTags.has(entry.tag)) continue
      seenTags.add(entry.tag)
      checked++
      const tagManifest = await readManifest(client, candidate.full_name, entry.tag, packagePath, warn)
      if (tagManifest === null || isPrivate(tagManifest) || !isBundle(tagManifest)) continue
      if (tagManifest.name !== name || tagManifest.version !== entry.version) continue
      let commit
      try {
        commit = await client.getCommit(candidate.full_name, entry.tag)
      } catch (error) {
        warn(`${label}@${entry.version}: cannot resolve tag commit: ${error.message}`)
        continue
      }
      const sha = commitSha(commit?.sha)
      if (sha === undefined) {
        warn(`${label}@${entry.version}: tag has no commit SHA; skipped`)
        continue
      }
      const release = makeRelease(tagManifest, entry.version, commitTime(commit), gitSource(sha), `${label}@${entry.version}`, warn)
      if (release !== undefined) releases.push({ ...release, rank: entry.name === undefined ? 1 : 0 })
    }
  }

  const byVersion = new Map()
  for (const release of releases) {
    const existing = byVersion.get(release.version)
    if (existing === undefined
      || release.rank < existing.rank
      || (release.rank === existing.rank && release.publishTimestamp < existing.publishTimestamp)) {
      byVersion.set(release.version, release)
    }
  }
  return [...byVersion.values()]
    .sort((left, right) => semver.rcompare(left.version, right.version))
    .map(({ rank, ...release }) => release)
}

/** npm weekly downloads from the public npm API; undefined when unavailable. */
async function npmDownloads(name, config) {
  const url = `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(name)}`
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-github-plugin-index' },
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }
    const value = await response.json()
    return Number.isSafeInteger(value?.downloads) && value.downloads >= 0 ? value.downloads : undefined
  } catch {
    return undefined
  }
}

/** Extract all plugin entries from one repository candidate. */
async function processRepo(candidate, config, client, log) {
  const fullName = candidate.full_name
  const warnings = []
  const warn = (message) => warnings.push(message)
  const { branch, manifests } = await discoverManifests(candidate, config, client, warn)
  if (manifests.length === 0) return { plugins: [], warnings }

  let stars = candidate.stargazers_count
  if (stars === undefined) {
    try {
      const repository = await client.getRepository(fullName)
      if (Number.isSafeInteger(repository?.stargazers_count) && repository.stargazers_count >= 0) stars = repository.stargazers_count
    } catch {
      // Stars are optional.
    }
  }
  const topics = candidate.topics.filter(topic => typeof topic === 'string' && TOPIC_ID.test(topic))

  const plugins = []
  for (const { path: packagePath, manifest } of manifests) {
    const name = nonEmptyString(manifest.name)
    if (name === undefined) {
      warn(`${fullName}${packagePath === '' ? '' : `#${packagePath}`}: package.json has no name; skipped`)
      continue
    }
    const label = `${fullName}${packagePath === '' ? '' : `#${packagePath}`}`
    const releases = []

    const npm = await fetchPackument(name, config)
    if (npm.error !== undefined) warn(`${label}: ${npm.error.message}`)
    const npmList = npm.packument === undefined
      ? []
      : npmReleases(npm.packument, name, config, label, warn)
    if (npmList.length > 0 && config.preferNpm) {
      releases.push(...npmList)
    } else {
      if (npmList.length > 0) releases.push(...npmList)
      if (config.includeGitVersions) {
        if (npmList.length === 0 || !config.preferNpm) {
          try {
            const git = await gitReleases(candidate, branch, packagePath, manifest, name, client, config, label, warn)
            for (const release of git) {
              if (!releases.some(existing => existing.version === release.version)) releases.push(release)
            }
          } catch (error) {
            warn(`${label}: git versions failed: ${error.message}`)
          }
        }
      }
    }
    if (releases.length === 0) {
      warn(`${label}: no installable DSH bundle versions found; skipped`)
      continue
    }

    const sorted = [...releases].sort((left, right) => semver.rcompare(left.version, right.version))
    const display = await readDisplay(client, candidate, branch, packagePath, manifest, config, label, warn)
    const metadata = { keywords: display.display.metadata.keywords }
    const sortKeys = {}
    if (config.includeStars && stars !== undefined) sortKeys.github_stars = stars
    if (Object.keys(sortKeys).length > 0) metadata.sortKeys = sortKeys
    plugins.push({
      entry: {
        name,
        title: name,
        ...display.display.description === undefined ? {} : { description: display.display.description },
        ...display.display.icon === undefined ? {} : { icon: display.display.icon },
        ...display.display.author === undefined ? {} : { author: display.display.author },
        ...display.display.homepage === undefined ? {} : { homepage: display.display.homepage },
        repository: display.display.repository,
        metadata,
        versions: sorted,
      },
      iconFile: display.iconFile,
      topics,
    })
  }
  if (plugins.length > 0 && log !== undefined) {
    log(`found ${plugins.length} plugin(s) in ${fullName}`)
  }
  return { plugins, warnings }
}

/**
 * Generate an index from GitHub search results.
 * @param {Record<string, unknown>} rawConfig
 * @param {{ cwd?: string, token?: string, log?: (message: string) => void, verbose?: boolean }} [options]
 */
export async function generate(rawConfig, options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const log = options.log ?? ((message) => { console.error(message) })
  const verbose = options.verbose === true
  const config = normalizeConfig(rawConfig, { cwd })
  const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  const client = new GitHubClient({
    token,
    timeoutMs: config.timeoutMs,
    maxWaitMs: config.maxWaitMs,
    maxRetries: config.maxRetries,
    log,
  })

  const warnings = []
  const { candidates, searchErrors, searchQueries } = await collectCandidates(config, client, warnings)
  log(`search: ${searchQueries} queries, ${candidates.length} repositories selected${searchErrors.length > 0 ? `, ${searchErrors.length} search error(s)` : ''}`)

  const errors = []
  const results = await mapLimit(candidates, config.concurrency, async (candidate) => {
    try {
      const result = await processRepo(candidate, config, client, undefined)
      warnings.push(...result.warnings)
      return result.plugins
    } catch (error) {
      const message = `${candidate.full_name}: ${error.message}`
      errors.push(message)
      warnings.push(message)
      return []
    }
  })
  if (errors.length > config.maxRepoErrors) {
    throw new Error(`too many repository errors (${errors.length} > maxRepoErrors ${config.maxRepoErrors}); first: ${errors[0]}`)
  }

  const names = new Set()
  const kept = []
  for (const plugin of results.flat()) {
    if (names.has(plugin.entry.name)) {
      warnings.push(`${plugin.entry.name}: listed by more than one repository; keeping the first`)
      continue
    }
    names.add(plugin.entry.name)
    kept.push(plugin)
  }
  if (kept.length === 0) throw new Error('no DSH plugins were found in the selected repositories')

  if (config.includeNpmDownloads) {
    await mapLimit(kept, config.concurrency, async (plugin) => {
      if (!plugin.entry.versions.some(version => version.source.type === 'npm')) return
      const downloads = await npmDownloads(plugin.entry.name, config)
      if (downloads === undefined) return
      plugin.entry.metadata.sortKeys = { ...(plugin.entry.metadata.sortKeys ?? {}), npm_weekly_downloads: downloads }
    })
  }

  const labelCounts = new Map()
  for (const plugin of kept) {
    for (const topic of plugin.topics) labelCounts.set(topic, (labelCounts.get(topic) ?? 0) + 1)
  }
  const declaredLabels = [...labelCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, config.maxLabels)
    .map(([topic]) => topic)
  const labelSet = new Set(declaredLabels)
  for (const plugin of kept) {
    const labels = [...new Set(plugin.topics.filter(topic => labelSet.has(topic)))]
    if (labels.length > 0) plugin.entry.metadata.labels = labels
  }

  kept.sort((left, right) => (right.entry.metadata.sortKeys?.github_stars ?? 0) - (left.entry.metadata.sortKeys?.github_stars ?? 0)
    || left.entry.name.localeCompare(right.entry.name))

  const metadata = {}
  if (declaredLabels.length > 0) {
    metadata.labels = Object.fromEntries(declaredLabels.map(topic => [topic, { title: { en: topic, zh: topic } }]))
  }
  const sortKeys = {}
  for (const [id, declaration] of Object.entries(METRIC_DECLARATIONS)) {
    if (kept.some(plugin => plugin.entry.metadata.sortKeys !== undefined && Object.hasOwn(plugin.entry.metadata.sortKeys, id))) {
      sortKeys[id] = declaration
    }
  }
  if (Object.keys(sortKeys).length > 0) metadata.sortKeys = sortKeys

  const index = {
    format: 1,
    title: config.title,
    ...config.description === undefined ? {} : { description: config.description },
    ...Object.keys(metadata).length === 0 ? {} : { metadata },
    plugins: kept.map(plugin => plugin.entry),
  }

  try {
    parseMarketIndex(index, VALIDATION_URL)
  } catch (error) {
    throw new Error(`generated index failed format validation: ${error.message}`)
  }

  const icons = new Map()
  for (const plugin of kept) {
    if (plugin.entry.icon?.startsWith('icons/') === true) {
      if (plugin.iconFile === undefined) throw new Error(`${plugin.entry.name}: icon file is missing`)
      icons.set(plugin.entry.icon, plugin.iconFile.bytes)
    }
  }

  await rm(config.output, { recursive: true, force: true })
  await mkdir(config.output, { recursive: true })
  for (const [path, bytes] of icons) {
    const file = join(config.output, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, bytes)
  }
  const indexFile = join(config.output, 'index.json')
  await writeFile(indexFile, `${JSON.stringify(index, null, 2)}\n`)

  for (const warning of warnings) if (verbose) log(`warn: ${warning}`)
  const versionCount = kept.reduce((sum, plugin) => sum + plugin.entry.versions.length, 0)
  log(`done: ${kept.length} plugins, ${versionCount} versions, ${icons.size} icon file(s), ${warnings.length} warning(s), ${errors.length} repository error(s) -> ${indexFile}`)

  return {
    config,
    index,
    warnings,
    errors,
    summary: {
      repositoriesSelected: candidates.length,
      plugins: kept.length,
      versions: versionCount,
      icons: icons.size,
      warnings: warnings.length,
      errors: errors.length,
      searchErrors: searchErrors.length,
    },
  }
}
