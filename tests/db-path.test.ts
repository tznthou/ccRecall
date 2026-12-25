// SPDX-License-Identifier: Apache-2.0
//
// Every entry point has to open the same database. The two maintenance scripts
// used to ignore CCRECALL_DB_PATH, so anyone who had moved their database got
// a report on, or a rewrite of, the default one instead.
//
// The scripts are spawned for real, each with a throwaway HOME, so neither the
// default path nor an inherited CCRECALL_DB_PATH can reach a live database.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Database } from '../src/core/database'
import { resolveDbPath } from '../src/core/defaults'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let home: string
let defaultDb: string
let movedDb: string
let flagDb: string

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'ccrecall-db-path-'))
  defaultDb = path.join(home, '.ccrecall', 'ccrecall.db')
  movedDb = path.join(home, 'moved', 'memories.db')
  flagDb = path.join(home, 'flag', 'memories.db')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function runScript(script: string, args: string[], dbPathEnv?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home }
  delete env.CCRECALL_DB_PATH
  if (dbPathEnv !== undefined) env.CCRECALL_DB_PATH = dbPathEnv
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join('scripts', script), ...args],
    { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 30_000 },
  )
}

describe('resolveDbPath', () => {
  let savedHome: string | undefined
  let savedDbPath: string | undefined

  beforeEach(() => {
    savedHome = process.env.HOME
    savedDbPath = process.env.CCRECALL_DB_PATH
    process.env.HOME = home
    delete process.env.CCRECALL_DB_PATH
  })

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedDbPath === undefined) delete process.env.CCRECALL_DB_PATH
    else process.env.CCRECALL_DB_PATH = savedDbPath
  })

  it('defaults to ~/.ccrecall/ccrecall.db', () => {
    expect(resolveDbPath()).toBe(defaultDb)
  })

  it('returns CCRECALL_DB_PATH when it is set', () => {
    process.env.CCRECALL_DB_PATH = movedDb
    expect(resolveDbPath()).toBe(movedDb)
  })
})

describe('scripts/backfill-memory-topics.ts', () => {
  const run = (args: string[], dbPathEnv?: string) =>
    runScript('backfill-memory-topics.ts', args, dbPathEnv)

  it('opens the database CCRECALL_DB_PATH names and leaves the default alone', () => {
    const r = run([], movedDb)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`DB: ${movedDb}\n`)
    expect(existsSync(movedDb)).toBe(true)
    expect(existsSync(defaultDb)).toBe(false)
  })

  it('opens the default database when CCRECALL_DB_PATH is unset', () => {
    const r = run([])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`DB: ${defaultDb}\n`)
    expect(existsSync(defaultDb)).toBe(true)
  })

  it('lets --db win over CCRECALL_DB_PATH', () => {
    const r = run(['--db', flagDb], movedDb)
    expect(r.status, r.stderr).toBe(0)
    expect(existsSync(flagDb)).toBe(true)
    expect(existsSync(movedDb)).toBe(false)
  })
})

describe('scripts/recall-hit-rate-report.ts', () => {
  const QUERY = 'needle'
  let logPath: string

  // The report counts a zero-hit query as a literal mismatch when some memory
  // contains it. Only the database under test holds the needle, so the count
  // says which one was opened.
  const seed = (dbPath: string, content: string): void => {
    const db = new Database(dbPath)
    db.saveMemory({ sessionId: null, messageId: null, content, type: 'discovery' })
    db.close()
  }

  const literalMismatches = (args: string[], dbPathEnv?: string): number => {
    const r = runScript('recall-hit-rate-report.ts', ['--log', logPath, '--json', ...args], dbPathEnv)
    expect(r.status, r.stderr).toBe(0)
    return (JSON.parse(r.stdout) as { literalMismatch: number }).literalMismatch
  }

  beforeEach(() => {
    mkdirSync(path.join(home, 'logs'))
    logPath = path.join(home, 'logs', 'recall-query.log.jsonl')
    writeFileSync(logPath, JSON.stringify({
      ts: '2026-01-01T00:00:00.000Z', query: QUERY, queryLen: QUERY.length,
      hitCount: 0, projectId: null, limit: 5, maxTokens: null,
    }) + '\n')
  })

  it('reads the database CCRECALL_DB_PATH names', () => {
    seed(defaultDb, 'unrelated')
    seed(movedDb, `has the ${QUERY}`)
    expect(literalMismatches([], movedDb)).toBe(1)
  })

  it('reads the default database when CCRECALL_DB_PATH is unset', () => {
    seed(defaultDb, `has the ${QUERY}`)
    expect(literalMismatches([])).toBe(1)
  })

  it('lets --db win over CCRECALL_DB_PATH', () => {
    seed(movedDb, 'unrelated')
    seed(flagDb, `has the ${QUERY}`)
    expect(literalMismatches(['--db', flagDb], movedDb)).toBe(1)
  })
})
