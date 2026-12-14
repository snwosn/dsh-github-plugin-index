/** Load, merge, and validate the generator configuration. */
import { resolve, sep } from 'node:path'
import { isPlainObject } from './util.mjs'

export const DEFAULT_QUERIES = [
  'topic:dsh-plugin',
  'topic:deepseek-harness',
  '"dsh-plugin" in:name,description,topics',
  '"deepseek-harness" in:name,description,topics',
]

export const DEFAULT_CONFIG = {
  title: { en: 'DSH GitHub Plugins', zh: 'DSH GitHub 插件索引' },
  description: { en: 'DeepSeek Harness plugins discovered from GitHub repositories.', zh: '通过 GitHub 仓库搜索发现的 DeepSeek Harness 插件。' },
  queries: DEFAULT_QUERIES,
  searchSort: 'stars',
  searchOrder: 'desc',
  pagesPerQuery: 2,
  maxRepos: 120,
  minStars: 0,
  extraRepos: [],
  excludeRepos: [],
  includeForks: false,
  includeArchived: false,
  includeMonorepos: true,
  maxManifestsPerRepo: 20,
  preferNpm: true,
  includeGitVersions: true,
  maxTagsPerPackage: 3,
  includeStars: true,
  includeNpmDownloads: true,
  inlineIconBytes: 8192,
  maxIconBytes: 262144,
  maxLabels: 40,
  concurrency: 4,
  timeoutMs: 20000,
  maxWaitMs: 90000,
  maxRetries: 3,
  maxRepoErrors: 5,
  registry: 'https://registry.npmjs.org/',
  output: 'public',
}

/** Validate one LocalizedText input (non-empty string or all-string map with `en`). */
function localized(value, path) {
  if (typeof value === 'string') {
    if (value.trim() === '') throw new Error(`${path} must not be empty`)
    return value
  }
  if (!isPlainObject(value)) throw new Error(`${path} must be a string or a localized object`)
  const entries = Object.entries(value)
  if (entries.length === 0) throw new Error(`${path} must not be empty`)
  for (const [language, text] of entries) {
    if (!/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/iu.test(language)) throw new Error(`${path} has invalid language key: ${language}`)
    if (typeof text !== 'string' || text.trim() === '') throw new Error(`${path}.${language} must be a non-empty string`)
  }
  if (typeof value.en !== 'string' || value.en.trim() === '') throw new Error(`${path} must contain an "en" entry`)
  return value
}

function optionalLocalized(value, path) {
  return value === undefined ? undefined : localized(value, path)
}

function stringArray(value, path) {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error(`${path} must be an array of strings`)
  return value
}

function integer(value, path, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${path} must be an integer from ${min} to ${max}`)
  return value
}

function boolean(value, path) {
  if (typeof value !== 'boolean') throw new Error(`${path} must be true or false`)
  return value
}

/** Accept `owner/name` or a GitHub repository URL; return `owner/name`. */
export function normalizeRepoName(value, path) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${path} must be "owner/name" or a GitHub URL`)
  let text = value.trim()
  if (/^https?:\/\//iu.test(text)) {
    let url
    try {
      url = new URL(text)
    } catch {
      throw new Error(`${path} is not a valid URL: ${value}`)
    }
    if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') throw new Error(`${path} must point at github.com: ${value}`)
    const parts = url.pathname.replace(/^\/+|\/+$/gu, '').replace(/\.git$/u, '').split('/')
    if (parts.length !== 2) throw new Error(`${path} must name a repository root: ${value}`)
    text = `${parts[0]}/${parts[1]}`
  }
  const parts = text.split('/')
  if (parts.length !== 2 || parts.some(part => part.trim() === '')) throw new Error(`${path} must be "owner/name": ${value}`)
  return text
}

/**
 * Merge user config with defaults and validate every field.
 * @param {Record<string, unknown>} input parsed config JSON
 * @param {{ cwd?: string }} [options]
 */
export function normalizeConfig(input = {}, options = {}) {
  if (!isPlainObject(input)) throw new Error('config must be a JSON object')
  const cwd = options.cwd ?? process.cwd()
  const merged = { ...DEFAULT_CONFIG, ...input }

  const title = localized(merged.title, 'title')
  const description = optionalLocalized(merged.description, 'description')

  const queries = [...new Set(stringArray(merged.queries, 'queries').map(query => query.trim()).filter(Boolean))]
  if (queries.length === 0) throw new Error('queries must contain at least one search query')
  if (queries.some(query => query === '')) throw new Error('queries must not contain blank strings')

  const searchSort = merged.searchSort
  if (!['stars', 'updated', 'best-match'].includes(searchSort)) throw new Error('searchSort must be "stars", "updated", or "best-match"')
  const searchOrder = merged.searchOrder
  if (!['asc', 'desc'].includes(searchOrder)) throw new Error('searchOrder must be "asc" or "desc"')

  const registry = (() => {
    if (typeof merged.registry !== 'string' || !URL.canParse(merged.registry)) throw new Error('registry must be an absolute http(s) URL')
    const url = new URL(merged.registry)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('registry must be an absolute http(s) URL')
    return url.href.replace(/\/?$/u, '/')
  })()

  const inlineIconBytes = integer(merged.inlineIconBytes, 'inlineIconBytes', { min: 0, max: 32768 })
  const maxIconBytes = integer(merged.maxIconBytes, 'maxIconBytes', { min: 0 })
  if (maxIconBytes < inlineIconBytes) throw new Error('maxIconBytes must be at least inlineIconBytes')

  const output = (() => {
    if (typeof merged.output !== 'string' || merged.output.trim() === '') throw new Error('output must be a relative directory path')
    if (/^(?:[A-Za-z]:)?[\\/]/u.test(merged.output)) throw new Error('output must be a relative directory path')
    const resolved = resolve(cwd, merged.output)
    if (resolved !== cwd && !resolved.startsWith(cwd + sep)) throw new Error('output must stay inside the session working directory')
    if (resolved === cwd) throw new Error('output must be a dedicated subdirectory, not the working directory itself')
    return resolved
  })()

  const extraRepos = stringArray(merged.extraRepos, 'extraRepos').map((value, index) => normalizeRepoName(value, `extraRepos[${index}]`))
  const excludeRepos = stringArray(merged.excludeRepos, 'excludeRepos').map((value, index) => normalizeRepoName(value, `excludeRepos[${index}]`))

  return {
    title,
    ...description === undefined ? {} : { description },
    queries,
    searchSort,
    searchOrder,
    pagesPerQuery: integer(merged.pagesPerQuery, 'pagesPerQuery', { min: 1, max: 10 }),
    maxRepos: integer(merged.maxRepos, 'maxRepos', { min: 0 }),
    minStars: integer(merged.minStars, 'minStars', { min: 0 }),
    extraRepos,
    excludeRepos,
    includeForks: boolean(merged.includeForks, 'includeForks'),
    includeArchived: boolean(merged.includeArchived, 'includeArchived'),
    includeMonorepos: boolean(merged.includeMonorepos, 'includeMonorepos'),
    maxManifestsPerRepo: integer(merged.maxManifestsPerRepo, 'maxManifestsPerRepo', { min: 0 }),
    preferNpm: boolean(merged.preferNpm, 'preferNpm'),
    includeGitVersions: boolean(merged.includeGitVersions, 'includeGitVersions'),
    maxTagsPerPackage: integer(merged.maxTagsPerPackage, 'maxTagsPerPackage', { min: 0 }),
    includeStars: boolean(merged.includeStars, 'includeStars'),
    includeNpmDownloads: boolean(merged.includeNpmDownloads, 'includeNpmDownloads'),
    inlineIconBytes,
    maxIconBytes,
    maxLabels: integer(merged.maxLabels, 'maxLabels', { min: 0 }),
    concurrency: integer(merged.concurrency, 'concurrency', { min: 1, max: 16 }),
    timeoutMs: integer(merged.timeoutMs, 'timeoutMs', { min: 1000 }),
    maxWaitMs: integer(merged.maxWaitMs, 'maxWaitMs', { min: 0 }),
    maxRetries: integer(merged.maxRetries, 'maxRetries', { min: 0, max: 10 }),
    maxRepoErrors: integer(merged.maxRepoErrors, 'maxRepoErrors', { min: 0 }),
    registry,
    output,
    cwd,
  }
}
