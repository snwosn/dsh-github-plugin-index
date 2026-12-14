import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { generate } from '../src/generate.mjs'

const originalFetch = globalThis.fetch

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function textResponse(value, status = 200) {
  return new Response(value, { status, headers: { 'content-type': 'text/plain' } })
}

function installMock(handler) {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    return handler(url, init)
  }
}

function restoreFetch() {
  globalThis.fetch = originalFetch
}

const sha = (char) => char.repeat(40)

test('generates a valid git-sourced index from search results', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-index-git-'))
  const manager = 'dsh-demo-git'
  const manifest = {
    name: manager,
    version: '1.2.0',
    description: 'Demo DSH plugin',
    keywords: ['dsh-plugin', 'demo'],
    author: 'Demo Author',
    homepage: 'https://example.com/demo',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const calls = []
  installMock((url, init) => {
    calls.push(url)
    const parsed = new URL(url)
    if (parsed.hostname === 'api.github.com' && parsed.pathname === '/search/repositories') {
      return jsonResponse({
        total_count: 1,
        incomplete_results: false,
        items: [{
          full_name: 'acme/dsh-demo',
          default_branch: 'main',
          stargazers_count: 12,
          topics: ['dsh-plugin', 'demo'],
          fork: false,
          archived: false,
        }],
      })
    }
    if (parsed.hostname === 'raw.githubusercontent.com') {
      const path = parsed.pathname
      if (path === `/acme/dsh-demo/main/package.json`) return textResponse(JSON.stringify(manifest))
      if (path === `/acme/dsh-demo/v1.1.0/package.json`) return textResponse(JSON.stringify({ ...manifest, version: '1.1.0' }))
      if (path === `/acme/dsh-demo/v1.2.0/package.json`) return textResponse(JSON.stringify(manifest))
      if (path.endsWith('.svg') || path.endsWith('.png') || path.endsWith('.webp')) return new Response('', { status: 404 })
      return new Response('', { status: 404 })
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname === '/repos/acme/dsh-demo/commits/main') {
      return jsonResponse({ sha: sha('a'), commit: { committer: { date: '2024-02-03T00:00:00Z' } } })
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname === '/repos/acme/dsh-demo/tags') {
      return jsonResponse([{ name: 'v1.2.0' }, { name: 'v1.1.0' }])
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/commits/v1.1.0')) {
      return jsonResponse({ sha: sha('b'), commit: { committer: { date: '2024-01-01T00:00:00Z' } } })
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/commits/v1.2.0')) {
      return jsonResponse({ sha: sha('c'), commit: { committer: { date: '2024-02-01T00:00:00Z' } } })
    }
    if (parsed.hostname === 'registry.npmjs.org') {
      return jsonResponse({ error: 'Not found' }, 404)
    }
    return jsonResponse({ message: `unmocked ${url}` }, 500)
  })
  try {
    const result = await generate({
      queries: ['topic:dsh-plugin'],
      maxRepos: 5,
      pagesPerQuery: 1,
      includeNpmDownloads: false,
    }, { cwd, log: () => {} })
    assert.equal(result.index.format, 1)
    assert.equal(result.index.plugins.length, 1)
    const plugin = result.index.plugins[0]
    assert.equal(plugin.name, manager)
    assert.equal(plugin.description, 'Demo DSH plugin')
    assert.equal(plugin.author, 'Demo Author')
    assert.equal(plugin.metadata.sortKeys.github_stars, 12)
    assert.deepEqual(plugin.metadata.keywords, ['dsh-plugin', 'demo'])
    assert.deepEqual(plugin.metadata.labels, ['dsh-plugin', 'demo'])
    assert.deepEqual(plugin.versions.map(version => version.version), ['1.2.0', '1.1.0'])
    assert.ok(plugin.versions.every(version => version.source.type === 'git'))
    assert.equal(plugin.versions[0].source.commit, sha('c'))
    assert.equal(plugin.versions[0].publishTimestamp, Math.floor(Date.parse('2024-02-01T00:00:00Z') / 1000))

    const onDisk = JSON.parse(await readFile(join(cwd, 'public', 'index.json'), 'utf8'))
    assert.equal(onDisk.plugins[0].name, manager)
    assert.ok(calls.some(url => url.includes('/search/repositories')))
  } finally {
    restoreFetch()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('prefers npm versions and reads npm downloads', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-index-npm-'))
  const manifest = {
    name: 'dsh-demo-npm',
    version: '2.0.0',
    description: 'NPM Demo plugin',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    peerDependencies: { '@deepseek-ai/dsh': '^0.2.0' },
  }
  installMock((url) => {
    const parsed = new URL(url)
    if (parsed.hostname === 'api.github.com' && parsed.pathname === '/search/repositories') {
      return jsonResponse({
        items: [{
          full_name: 'acme/dsh-demo-npm',
          default_branch: 'main',
          stargazers_count: 5,
          topics: ['dsh-plugin'],
          fork: false,
          archived: false,
        }],
      })
    }
    if (parsed.hostname === 'raw.githubusercontent.com') {
      if (parsed.pathname === '/acme/dsh-demo-npm/main/package.json') return textResponse(JSON.stringify(manifest))
      return new Response('', { status: 404 })
    }
    if (parsed.hostname === 'registry.npmjs.org') {
      return jsonResponse({
        name: manifest.name,
        'dist-tags': { latest: '2.0.0' },
        versions: {
          '1.0.0': { ...manifest, version: '1.0.0' },
          '2.0.0': manifest,
          '2.1.0': { ...manifest, version: '2.1.0', deprecated: 'use 2.0.0' },
        },
        time: {
          '1.0.0': '2024-01-01T00:00:00Z',
          '2.0.0': '2024-02-01T00:00:00Z',
          '2.1.0': '2024-03-01T00:00:00Z',
        },
      })
    }
    if (parsed.hostname === 'api.npmjs.org') return jsonResponse({ downloads: 321 })
    return jsonResponse({ message: `unmocked ${url}` }, 500)
  })
  try {
    const result = await generate({ queries: ['topic:dsh-plugin'], maxRepos: 5, pagesPerQuery: 1 }, { cwd, log: () => {} })
    const plugin = result.index.plugins[0]
    assert.deepEqual(plugin.versions.map(version => version.version), ['2.0.0', '1.0.0'])
    assert.ok(plugin.versions.every(version => version.source.type === 'npm'))
    assert.equal(plugin.versions[0].engines.dsh, '^0.2.0')
    assert.equal(plugin.metadata.sortKeys.npm_weekly_downloads, 321)
    assert.equal(result.index.metadata.sortKeys.npm_weekly_downloads.order, 'desc')
  } finally {
    restoreFetch()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('scans monorepo package.json files when the root is not a bundle', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-index-monorepo-'))
  const pluginManifest = {
    name: 'dsh-mono-plugin',
    version: '0.1.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  installMock((url) => {
    const parsed = new URL(url)
    if (parsed.hostname === 'api.github.com' && parsed.pathname === '/search/repositories') {
      return jsonResponse({ items: [{ full_name: 'acme/mono', default_branch: 'main', stargazers_count: 1, topics: [], fork: false, archived: false }] })
    }
    if (parsed.hostname === 'raw.githubusercontent.com') {
      if (parsed.pathname === '/acme/mono/main/package.json') return textResponse(JSON.stringify({ name: 'mono', private: true }))
      if (parsed.pathname === '/acme/mono/main/packages/demo/package.json') return textResponse(JSON.stringify(pluginManifest))
      if (parsed.pathname === '/acme/mono/main/packages/other/package.json') return textResponse(JSON.stringify({ name: 'other' }))
      return new Response('', { status: 404 })
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/git/trees/main')) {
      return jsonResponse({
        tree: [
          { type: 'blob', path: 'package.json' },
          { type: 'blob', path: 'packages/demo/package.json' },
          { type: 'blob', path: 'packages/other/package.json' },
          { type: 'blob', path: 'node_modules/x/package.json' },
        ],
      })
    }
    if (parsed.hostname === 'registry.npmjs.org') return jsonResponse({ error: 'not found' }, 404)
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/commits/main')) {
      return jsonResponse({ sha: sha('d'), commit: { committer: { date: '2024-01-01T00:00:00Z' } } })
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/tags')) return jsonResponse([])
    return jsonResponse({ message: `unmocked ${url}` }, 500)
  })
  try {
    const result = await generate({ queries: ['x'], maxRepos: 5, pagesPerQuery: 1 }, { cwd, log: () => {} })
    assert.equal(result.index.plugins.length, 1)
    const plugin = result.index.plugins[0]
    assert.equal(plugin.name, 'dsh-mono-plugin')
    assert.deepEqual(plugin.repository, { url: 'https://github.com/acme/mono', directory: 'packages/demo' })
    assert.equal(plugin.versions[0].source.path, 'packages/demo')
  } finally {
    restoreFetch()
    await rm(cwd, { recursive: true, force: true })
  }
})
