import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeRepoName } from '../src/config.mjs'
import { authorName, dshRange, isBundle, isPrivate, keywordsOf, releaseTag } from '../src/manifest.mjs'

test('isBundle accepts a string or string-array patch only', () => {
  assert.equal(isBundle({ dsh: { bundle: { patch: './cordis.patch.yml' } } }), true)
  assert.equal(isBundle({ dsh: { bundle: { patch: ['./a.yml', './b.yml'] } } }), true)
  assert.equal(isBundle({ dsh: { bundle: { patch: ['ok', 1] } } }), false)
  assert.equal(isBundle({ dsh: { bundle: {} } }), false)
  assert.equal(isBundle({}), false)
  assert.equal(isBundle(undefined), false)
})

test('isPrivate only reads boolean true', () => {
  assert.equal(isPrivate({ private: true }), true)
  assert.equal(isPrivate({ private: 'true' }), false)
  assert.equal(isPrivate({}), false)
})

test('dshRange uses engines.dsh, then DSH peer ranges', () => {
  assert.equal(dshRange({ engines: { dsh: '^0.2.0' } }), '^0.2.0')
  assert.equal(dshRange({ engines: { dsh: 'workspace:*' } })?.constructor, Error)
  assert.equal(dshRange({ engines: { dsh: 'not-a-range' } })?.constructor, Error)
  assert.equal(dshRange({ peerDependencies: { '@deepseek-ai/dsh': '^0.2.0' } }), '^0.2.0')
  assert.equal(dshRange({ peerDependencies: { '@deepseek-ai/dsh': 'workspace:*' } }), undefined)
  assert.equal(dshRange({ peerDependencies: { '@deepseek-ai/dsh': '*' } }), undefined)
  assert.equal(dshRange({ peerDependencies: { 'some-other': '^1.0.0' } }), undefined)
})

test('dshRange combines independent peer ranges', () => {
  const range = dshRange({
    peerDependencies: {
      '@deepseek-ai/dsh': '^0.2.0',
      '@deepseek-ai/dsh-plugin-api': '>=0.2.1',
    },
  })
  assert.equal(typeof range, 'string')
  assert.match(range, /0\.2\.1/u)
})

test('releaseTag recognises unified and package-scoped tags only', () => {
  assert.deepEqual(releaseTag('v1.2.3'), { version: '1.2.3' })
  assert.deepEqual(releaseTag('1.2.3'), { version: '1.2.3' })
  assert.deepEqual(releaseTag('my-plugin@1.2.3'), { version: '1.2.3', name: 'my-plugin' })
  assert.deepEqual(releaseTag('@scope/pkg@1.2.3'), { version: '1.2.3', name: '@scope/pkg' })
  assert.equal(releaseTag('v1.2'), undefined)
  assert.equal(releaseTag('release-2024'), undefined)
  assert.deepEqual(releaseTag('v1.2.3-beta.1'), { version: '1.2.3-beta.1' })
})

test('manifest field helpers', () => {
  assert.equal(authorName('Jane <jane@example.com> (https://example.com)'), 'Jane')
  assert.equal(authorName({ name: 'Jane' }), 'Jane')
  assert.deepEqual(keywordsOf({ keywords: ['a', 'b'] }), ['a', 'b'])
  assert.equal(keywordsOf({ keywords: ['a', 1] }), undefined)
})

test('repository names accept owner/name and GitHub URLs', () => {
  assert.equal(normalizeRepoName('acme/plugin', 'x'), 'acme/plugin')
  assert.equal(normalizeRepoName('https://github.com/acme/plugin', 'x'), 'acme/plugin')
  assert.equal(normalizeRepoName('https://github.com/acme/plugin.git', 'x'), 'acme/plugin')
  assert.throws(() => normalizeRepoName('https://example.com/acme/plugin', 'x'), /github\.com/u)
  assert.throws(() => normalizeRepoName('acme', 'x'), /owner\/name/u)
})
