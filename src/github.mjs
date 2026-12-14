/** Minimal GitHub REST client for repository search, trees, commits, tags, and raw files. */
import { HttpError, sleep } from './util.mjs'

const API_ACCEPT = 'application/vnd.github+json'
const API_VERSION = '2022-11-28'

/** Encode a ref (branch, tag, commit) path segment-wise so slashes stay readable. */
function encodeRef(ref) {
  return String(ref).split('/').map(part => encodeURIComponent(part)).join('/')
}

/** Split and validate an `owner/name` repository identifier. */
function splitFullName(fullName) {
  const parts = String(fullName).split('/')
  if (parts.length !== 2 || parts.some(part => part.trim() === '')) {
    throw new Error(`invalid repository name: ${fullName}`)
  }
  return parts
}

export class GitHubClient {
  /**
   * @param {object} options
   * @param {string} [options.token] GitHub token; absent means unauthenticated.
   * @param {string} [options.apiBase]
   * @param {string} [options.rawBase]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxWaitMs] Longest rate-limit wait, after which the request fails.
   * @param {number} [options.maxRetries]
   * @param {(message: string) => void} [options.log]
   */
  constructor(options = {}) {
    this.token = options.token
    this.apiBase = (options.apiBase ?? 'https://api.github.com').replace(/\/+$/u, '')
    this.rawBase = (options.rawBase ?? 'https://raw.githubusercontent.com').replace(/\/+$/u, '')
    this.timeoutMs = options.timeoutMs ?? 20000
    this.maxWaitMs = options.maxWaitMs ?? 90000
    this.maxRetries = options.maxRetries ?? 3
    this.log = options.log ?? (() => {})
  }

  headers(accept) {
    const headers = {
      accept,
      'user-agent': 'dsh-github-plugin-index',
      'x-github-api-version': API_VERSION,
    }
    if (this.token) headers.authorization = `Bearer ${this.token}`
    return headers
  }

  /**
   * Wait requested by a rate-limited response, or undefined when the response is not a rate limit.
   * @returns {number | undefined} milliseconds
   */
  rateLimitWait(response, body) {
    const status = response.status
    const remaining = response.headers.get('x-ratelimit-remaining')
    const limited = status === 429
      || (status === 403 && (remaining === '0' || /rate limit|secondary rate/iu.test(body)))
    if (!limited) return undefined
    const retryAfter = Number(response.headers.get('retry-after'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000
    const reset = Number(response.headers.get('x-ratelimit-reset'))
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - Date.now())
    return 60000
  }

  /**
   * Perform one request with retries for transport errors, 5xx, and short rate-limit waits.
   * @param {string} url
   * @param {{ accept?: string, allow404?: boolean }} [options]
   * @returns {Promise<Response | null>} null only for a 404 with allow404.
   */
  async request(url, options = {}) {
    const accept = options.accept ?? API_ACCEPT
    let attempt = 0
    for (;;) {
      let response
      try {
        response = await fetch(url, {
          headers: this.headers(accept),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (error) {
        const reason = error?.cause?.message ?? error?.message ?? String(error)
        if (attempt < this.maxRetries) {
          const delay = 1000 * 2 ** attempt
          this.log(`request failed (${reason}); retrying in ${Math.round(delay / 1000)}s: ${url}`)
          await sleep(delay)
          attempt++
          continue
        }
        throw new HttpError(0, url, `request failed: ${reason}`)
      }

      if (response.ok) return response
      if (response.status === 404 && options.allow404) {
        await response.body?.cancel().catch(() => {})
        return null
      }

      let body = ''
      try {
        body = (await response.text()).slice(0, 500)
      } catch {
        // The status already explains the failure.
      }

      const waitMs = this.rateLimitWait(response, body)
      if (waitMs !== undefined) {
        if (attempt >= this.maxRetries) {
          throw new HttpError(response.status, url, `rate limited: ${response.status} ${response.statusText}`, body, response.headers)
        }
        if (waitMs > this.maxWaitMs) {
          const resetAt = new Date(Date.now() + waitMs).toISOString()
          throw new HttpError(
            response.status,
            url,
            `rate limit exceeded; retry would begin after ${resetAt} (> ${Math.round(this.maxWaitMs / 1000)}s)`,
            body,
            response.headers,
          )
        }
        this.log(`rate limited; waiting ${Math.ceil(waitMs / 1000)}s before retrying: ${url}`)
        await sleep(waitMs + 500)
        attempt++
        continue
      }

      if (response.status >= 500 && attempt < this.maxRetries) {
        const delay = 1000 * 2 ** attempt
        this.log(`HTTP ${response.status}; retrying in ${delay / 1000}s: ${url}`)
        await sleep(delay)
        attempt++
        continue
      }

      throw new HttpError(response.status, url, `HTTP ${response.status} ${response.statusText}`, body, response.headers)
    }
  }

  async json(url, options) {
    const response = await this.request(url, options)
    if (response === null) return null
    return response.json()
  }

  repoApi(fullName, suffix = '') {
    const [owner, name] = splitFullName(fullName)
    return `${this.apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`
  }

  /** Search repositories; returns the API response object. */
  async searchRepositories(query, { page = 1, perPage = 100, sort = 'stars', order = 'desc' } = {}) {
    const params = new URLSearchParams({ q: query, per_page: String(perPage), page: String(page) })
    if (sort && sort !== 'best-match') {
      params.set('sort', sort)
      if (order) params.set('order', order)
    }
    return this.json(`${this.apiBase}/search/repositories?${params}`)
  }

  /** Fetch one repository's metadata. */
  async getRepository(fullName) {
    return this.json(this.repoApi(fullName))
  }

  /** Fetch a recursive tree for a ref. */
  async getTree(fullName, ref) {
    return this.json(this.repoApi(fullName, `/git/trees/${encodeRef(ref)}?recursive=1`))
  }

  /** Fetch one commit (resolves annotated tags and branch names) with its date. */
  async getCommit(fullName, ref) {
    return this.json(this.repoApi(fullName, `/commits/${encodeRef(ref)}`))
  }

  /** List up to 100 repository tags (newest page). */
  async listTags(fullName) {
    return this.json(this.repoApi(fullName, '/tags?per_page=100'))
  }

  /** Build the raw file URL for a ref and repository-relative POSIX path. */
  rawUrl(fullName, ref, path) {
    const [owner, name] = splitFullName(fullName)
    const encodedPath = String(path).split('/').map(segment => encodeURIComponent(segment)).join('/')
    return `${this.rawBase}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${encodeRef(ref)}/${encodedPath}`
  }

  /** Fetch a raw file as bytes; returns null for 404. */
  async fetchRaw(fullName, ref, path) {
    const response = await this.request(this.rawUrl(fullName, ref, path), { accept: '*/*', allow404: true })
    if (response === null) return null
    return Buffer.from(await response.arrayBuffer())
  }

  /** Fetch a raw text file; returns null for 404. */
  async fetchRawText(fullName, ref, path) {
    const bytes = await this.fetchRaw(fullName, ref, path)
    return bytes === null ? null : bytes.toString('utf8')
  }
}
