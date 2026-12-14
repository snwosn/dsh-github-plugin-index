import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig } from '../src/config.mjs'

const cwd = process.cwd()

test('defaults and explicit values normalize', () => {
  const config = normalizeConfig({}, { cwd })
  assert.equal(config.registry, 'https://registry.npmjs.org/')
  assert.equal(config.output, `${cwd}${process.platform === 'win32' ? '\\' : '/'}public`)
  assert.ok(config.queries.length > 0)
})

test('rejects invalid localized text and limits', () => {
  assert.throws(() => normalizeConfig({ title: { zh: '只有中文' } }, { cwd }), /"en"/u)
  assert.throws(() => normalizeConfig({ queries: [] }, { cwd }), /at least one/u)
  assert.throws(() => normalizeConfig({ inlineIconBytes: 32769 }, { cwd }), /inlineIconBytes/u)
  assert.throws(() => normalizeConfig({ concurrency: 0 }, { cwd }), /concurrency/u)
  assert.throws(() => normalizeConfig({ output: '../outside' }, { cwd }), /inside the session/u)
  assert.throws(() => normalizeConfig({ output: 'C:\\outside' }, { cwd }), /relative directory/u)
})

test('normalizes registry and repo lists', () => {
  const config = normalizeConfig({
    registry: 'https://registry.example.com/npm',
    extraRepos: ['acme/one', 'https://github.com/acme/two.git'],
    excludeRepos: ['acme/three'],
  }, { cwd })
  assert.equal(config.registry, 'https://registry.example.com/npm/')
  assert.deepEqual(config.extraRepos, ['acme/one', 'acme/two'])
  assert.deepEqual(config.excludeRepos, ['acme/three'])
})
