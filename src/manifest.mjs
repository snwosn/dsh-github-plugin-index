/**
 * Rules read from package manifests, kept equal to the DSH plugin market generator.
 * Nothing here executes package code.
 */
import semver from 'semver'
import { isPlainObject, nonEmptyString } from './util.mjs'

/** Whether a manifest declares a DSH bundle. */
export function isBundle(manifest) {
  const bundle = manifest?.dsh?.bundle
  if (!isPlainObject(bundle)) return false
  return typeof bundle.patch === 'string'
    || (Array.isArray(bundle.patch) && bundle.patch.every(file => typeof file === 'string'))
}

/** Whether a manifest opts out of publication with `"private": true`. */
export function isPrivate(manifest) {
  return manifest?.private === true
}

/** DSH peer names whose ranges describe the required DSH version. */
const DSH_PEER = /^@deepseek-ai\/dsh(?:-|$)/u
/** Ranges that installation reads as the running DSH version. */
const CURRENT_DSH = new Set(['workspace:*', 'workspace:^', 'workspace:~'])
/** Most `||` alternatives the conjunction of DSH peer ranges may produce. */
const MAX_RANGE_ALTERNATIVES = 256

/** Whether installation reads `range` as a SemVer range. */
const validRange = range => range !== '' && !range.startsWith('workspace:') && semver.validRange(range) !== null

/**
 * The `engines.dsh` range an index lists for a manifest: its own `engines.dsh` string,
 * otherwise the conjunction of its `@deepseek-ai/dsh` and `@deepseek-ai/dsh-*` peer ranges.
 * @param {Record<string, unknown>} manifest
 * @returns {string | undefined | Error} range, undefined for any DSH version, or an error when no DSH version satisfies it.
 */
export function dshRange(manifest) {
  const declared = isPlainObject(manifest?.engines) ? manifest.engines.dsh : undefined
  const ranges = typeof declared === 'string'
    ? [declared]
    : Object.entries(isPlainObject(manifest?.peerDependencies) ? manifest.peerDependencies : {})
      .flatMap(([name, range]) => DSH_PEER.test(name) && typeof range === 'string' && !CURRENT_DSH.has(range) ? [range] : [])
  const used = [...new Set(ranges.map(range => range.trim()))].filter(range => range !== '*')
  if (used.length === 0) return undefined
  let combinations = [[]]
  for (const range of used) {
    if (!validRange(range)) return new Error(`DSH range ${JSON.stringify(range)} is not a valid SemVer range`)
    const alternatives = new semver.Range(range, { includePrerelease: true }).set
      .map(set => set.map(comparator => comparator.value).filter(Boolean))
    if (combinations.length * alternatives.length > MAX_RANGE_ALTERNATIVES) {
      return new Error(`DSH peer ranges combine into more than ${MAX_RANGE_ALTERNATIVES} alternatives`)
    }
    combinations = combinations.flatMap(prefix => alternatives.map(alternative => [...new Set([...prefix, ...alternative])]))
      .filter(combination => semver.minVersion(new semver.Range(combination.join(' ') || '*', { includePrerelease: true })) !== null)
  }
  if (combinations.length === 0) {
    return new Error(`no DSH version satisfies ${used.length === 1 ? 'the DSH range' : 'every DSH peer range'}: ${used.join(', ')}`)
  }
  const written = [...new Set(combinations.map(combination => combination.join(' ') || '*'))]
  if (written.includes('*')) return undefined
  return used.length === 1 ? used[0] : written.join(' || ')
}

/**
 * Parse a release tag: `vX.Y.Z` and `X.Y.Z` for every package, `<name>@X.Y.Z` for one package.
 * @param {string} tag
 * @returns {{ version: string, name?: string } | undefined}
 */
export function releaseTag(tag) {
  const groups = /^(?:(?<name>.+)@|v)?(?<version>[^@]+)$/u.exec(tag)?.groups
  if (groups === undefined) return undefined
  const version = groups.version ?? ''
  if (semver.valid(version) !== version) return undefined
  return groups.name === undefined ? { version } : { version, name: groups.name }
}

/**
 * The package author name without npm's email/URL decorations.
 * @param {unknown} author
 * @returns {string | undefined}
 */
export function authorName(author) {
  const value = isPlainObject(author) ? author.name : author
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/<[^>]*>|\([^)]*\)/gu, '').trim()
  return nonEmptyString(cleaned)
}

/** Keywords when the field is an array containing only strings; otherwise undefined. */
export function keywordsOf(manifest) {
  return Array.isArray(manifest?.keywords) && manifest.keywords.every(keyword => typeof keyword === 'string')
    ? [...manifest.keywords]
    : undefined
}
