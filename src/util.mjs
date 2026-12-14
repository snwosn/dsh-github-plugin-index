/** Small shared helpers. */

export class HttpError extends Error {
  /**
   * @param {number} status HTTP status, or 0 for a transport/timeout error.
   * @param {string} url Requested URL.
   * @param {string} message Short reason.
   * @param {string} [body] Response body excerpt.
   * @param {Headers} [headers] Response headers.
   */
  constructor(status, url, message, body = '', headers = undefined) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.url = url
    this.body = body
    this.headers = headers
  }
}

/** @param {number} ms */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

/** Whether `value` is a non-null, non-array object. */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A non-blank string, trimmed, or undefined. */
export function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** The absolute http(s) URL string of `value`, or undefined for anything else. */
export function httpUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return value
}

/**
 * Run `work` over `items` with at most `limit` calls in flight, preserving order.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} work
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, work) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await work(items[index], index)
    }
  }
  const count = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: count }, worker))
  return results
}

/** JSON-serializable deep clone for plain data. */
export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}
