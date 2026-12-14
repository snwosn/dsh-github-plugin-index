#!/usr/bin/env node
/** Command line entry: generate an index from a JSON config. */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { generate } from './generate.mjs'

function usage() {
  return [
    'Usage: node src/cli.mjs [options]',
    '',
    'Options:',
    '  --config <file>   Config JSON path (default: config.json)',
    '  --out <dir>       Output directory, relative to the current directory (overrides config.output)',
    '  --token <token>   GitHub token (default: GITHUB_TOKEN or GH_TOKEN environment variable)',
    '  --verbose         Print all warnings',
    '  --help            Show this text',
  ].join('\n')
}

function parseArgs(argv) {
  const args = { config: 'config.json', verbose: false }
  const value = (option, index) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('-')) throw new Error(`missing value for ${option}`)
    return next
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--verbose' || arg === '-v') args.verbose = true
    else if (arg === '--config' || arg === '-c') args.config = value(arg, index++)
    else if (arg === '--out' || arg === '-o') args.out = value(arg, index++)
    else if (arg === '--token' || arg === '-t') args.token = value(arg, index++)
    else throw new Error(`unknown option: ${arg}`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(usage())
    return
  }
  const cwd = process.cwd()
  const configPath = resolve(cwd, args.config)
  let raw
  try {
    raw = JSON.parse(await readFile(configPath, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read config ${configPath}: ${error.message}`)
  }
  if (args.out !== undefined) raw.output = args.out
  const token = args.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  const result = await generate(raw, {
    cwd,
    ...token === undefined ? {} : { token },
    verbose: args.verbose,
    log: (message) => console.error(message),
  })
  console.log(JSON.stringify(result.summary, null, 2))
}

main().catch((error) => {
  console.error(`error: ${error.message}`)
  process.exitCode = 1
})
