// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import BetterSqlite3 from 'better-sqlite3'
import { Database } from '../src/core/database'

/**
 * v28 — memories.original_content, the text compression is about to overwrite.
 * Rows compressed earlier stay NULL: their text is already gone, and copying the
 * stub would present it as the original.
 *
 * The rule lives in triggers because processes running an older version keep
 * writing to the same file, and nothing in their code knows the column.
 */

let tmpDir: string
let dbPath: string

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-v28-'))
  dbPath = path.join(tmpDir, 'test.db')
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

/** `>=`, not `=`: the runner skips every migration at or below MAX(version). */
function rewind(extraSql = ''): void {
  const raw = new BetterSqlite3(dbPath)
  raw.exec(`${extraSql}; DELETE FROM schema_version WHERE version >= 28`)
  raw.close()
}

/** Back to the v27 schema. Triggers first: SQLite refuses to drop a column they name. */
const TO_V27 = `
  DROP TRIGGER IF EXISTS memories_keep_original;
  DROP TRIGGER IF EXISTS memories_clear_original;
  ALTER TABLE memories DROP COLUMN original_content`

const ALL = 'SELECT * FROM memories ORDER BY id'

describe('migration v28', () => {
  it('adds a nullable column to a pre-v28 database and leaves every row as it was', () => {
    const seed = new Database(dbPath)
    seed.saveMemory({ sessionId: null, messageId: null, content: 'whole', type: 'decision', key: 'a' })
    seed.saveMemory({ sessionId: null, messageId: null, content: 'stub...', type: 'decision', key: 'b' })
    seed.rawExec("UPDATE memories SET compression_level = 1 WHERE key = 'b'")
    seed.close()
    rewind(TO_V27)

    const raw = new BetterSqlite3(dbPath)
    const before = raw.prepare(ALL).all() as Array<Record<string, unknown>>
    raw.close()
    expect(before).toHaveLength(2)
    expect(before[0]).not.toHaveProperty('original_content')

    const db = new Database(dbPath)
    expect(db.rawAll(ALL)).toEqual(before.map(r => ({ ...r, original_content: null })))
    const col = db.rawAll<{ name: string; type: string; notnull: number }>('PRAGMA table_info(memories)')
      .find(c => c.name === 'original_content')
    expect(col).toMatchObject({ type: 'TEXT', notnull: 0 })
    db.close()
  })

  it('is safe to re-run when the column already exists, and keeps stored originals', () => {
    const seed = new Database(dbPath)
    const id = seed.saveMemory({ sessionId: null, messageId: null, content: 'whole text', type: 'decision' })
    seed.updateMemoryContent(id, 'whole...', 1, '2026-12-01T00:00:00.000Z')
    const before = seed.rawAll<{ original_content: string }>(ALL)
    expect(before[0].original_content).toBe('whole text')
    seed.close()
    rewind()

    const db = new Database(dbPath)
    expect(db.rawAll(ALL)).toEqual(before)
    expect(db.rawAll('SELECT version FROM schema_version WHERE version = 28')).toHaveLength(1)
    db.close()
  })

  it('creates the triggers even when the column is already there', () => {
    new Database(dbPath).close()
    rewind('DROP TRIGGER IF EXISTS memories_keep_original; DROP TRIGGER IF EXISTS memories_clear_original')

    const db = new Database(dbPath)
    const id = db.saveMemory({ sessionId: null, messageId: null, content: 'whole text', type: 'decision' })
    db.rawExec(`UPDATE memories SET content = 'whole...', compression_level = 1 WHERE id = ${id}`)
    expect(db.rawAll('SELECT original_content FROM memories')).toEqual([{ original_content: 'whole text' }])
    db.close()
  })
})

describe('opening a pre-v28 file while another process is writing to it', () => {
  const HOLD_MS = 1000
  const MAX_ATTEMPTS = 3
  /** Room for every attempt; a normal run needs one. */
  const TIMEOUT_MS = 30_000

  /** Another process runs `sql` in a write transaction and holds it for HOLD_MS.
   *  Resolves once the lock is held; the returned function gives the time at
   *  which the holder let go. */
  function holdWriteLock(sql: string): Promise<() => Promise<number>> {
    const code = `
      const Db = require('better-sqlite3')
      const c = new Db(process.argv[1])
      c.exec('BEGIN IMMEDIATE')
      c.exec(process.argv[2])
      process.stdout.write('LOCKED\\n')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]))
      const releasedAt = Date.now()
      c.exec('COMMIT')
      c.close()
      process.stdout.write('RELEASED ' + releasedAt + '\\n')
    `
    const child = spawn(process.execPath, ['-e', code, dbPath, sql, String(HOLD_MS)], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    const closed = new Promise<number>((res) => child.on('close', () => res(Number(/RELEASED (\d+)/.exec(out)?.[1]))))
    return new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => {
        out += String(d)
        if (out.includes('LOCKED')) resolve(() => closed)
      })
      child.on('error', reject)
      child.on('exit', (status) => reject(new Error(`holder exited (${status}) before taking the lock`)))
    })
  }

  /** Opens a v27 file during the hold. The order start < release <= end is what
   *  shows the open met the lock and waited, with no guess about how long that
   *  takes. If this process stalled past the release, the attempt proves nothing
   *  and is repeated on a new file; never meeting the lock is a failure. */
  async function openDuring(sql: string): Promise<Database> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      dbPath = path.join(tmpDir, `attempt-${attempt}.db`)
      new Database(dbPath).close()
      rewind(TO_V27)

      const released = await holdWriteLock(sql)
      const start = Date.now()
      let db: Database | undefined
      let failure: unknown
      try { db = new Database(dbPath) } catch (err) { failure = err }
      const end = Date.now()
      const releasedAt = await released()
      if (!db) throw failure
      if (start < releasedAt) {
        expect(end).toBeGreaterThanOrEqual(releasedAt)
        return db
      }
      db.close()
    }
    throw new Error(`the open never met the lock in ${MAX_ATTEMPTS} attempts`)
  }

  it('waits for the lock and then migrates', async () => {
    const db = await openDuring('CREATE TABLE _contender (x)')
    expect(db.getSchemaVersion()).toBe(28)
    expect(db.rawAll('SELECT original_content FROM memories')).toEqual([])
    db.close()
  }, TIMEOUT_MS)

  it('does not run v28 again when the other process was the one migrating', async () => {
    // Uncommitted, so this side still reads version 27 before it waits.
    const db = await openDuring(`
      ALTER TABLE memories ADD COLUMN original_content TEXT;
      INSERT INTO schema_version (version, description) VALUES (28, 'by the other process')`)
    expect(db.rawAll('SELECT description FROM schema_version WHERE version = 28'))
      .toEqual([{ description: 'by the other process' }])
    db.close()
  }, TIMEOUT_MS)

  it('skips a migration that was applied after the version was first read', () => {
    new Database(dbPath).close()
    const read = vi.spyOn(Database.prototype, 'getSchemaVersion').mockReturnValueOnce(27)
    try {
      const db = new Database(dbPath)
      expect(db.getSchemaVersion()).toBe(28)
      db.close()
    } finally {
      read.mockRestore()
    }
  })
})

describe('processes running the previous version on a migrated file', () => {
  // Both statements copied verbatim from 1c7be60, the last version before v28.
  const OLD_COMPRESS = `
      UPDATE memories
      SET content = ?, compression_level = ?, compressed_at = ?
      WHERE id = ?
    `
  const OLD_UPSERT = `
            UPDATE memories
            SET content = ?, confidence = ?, type = ?, origin = ?,
                session_id = COALESCE(?, session_id),
                message_id = COALESCE(?, message_id),
                access_count = 0, last_accessed = NULL,
                compression_level = 0, compressed_at = NULL
            WHERE id = ?
          `
  const NOW = '2026-12-01T00:00:00.000Z'

  let db: Database
  let old: BetterSqlite3.Database
  let id: number

  beforeEach(() => {
    db = new Database(dbPath)
    id = db.saveMemory({ sessionId: null, messageId: null, content: 'full text A', type: 'decision', key: 'k-1', projectId: 'p' })
    old = new BetterSqlite3(dbPath)
  })

  afterEach(() => {
    // rank = 1 also compares the index with the content table.
    db.rawExec("INSERT INTO memories_fts(memories_fts, rank) VALUES ('integrity-check', 1)")
    old.close()
    db.close()
  })

  const oldCompress = (stub: string, level: number) => old.prepare(OLD_COMPRESS).run(stub, level, NOW, id)
  const oldUpsert = (text: string) => old.prepare(OLD_UPSERT).run(text, 0.8, 'decision', 'explicit', null, null, id)
  const byKey = () => {
    const [m] = db.getMemoriesByKey('k-1', 'p', 10)
    return { content: m.content, compressed: m.compressed }
  }
  const original = () => db.rawAll<{ original_content: string | null }>(
    `SELECT original_content FROM memories WHERE id = ${id}`)[0].original_content

  it('keeps the original when an old daemon compresses, through both levels', () => {
    oldCompress('stub A1', 1)
    expect(byKey()).toEqual({ content: 'full text A', compressed: false })
    oldCompress('stub A2', 2)
    expect(byKey()).toEqual({ content: 'full text A', compressed: false })
    expect(db.queryMemories('full text', 10, 'p')).toEqual([])
    expect(db.queryMemories('stub A2', 10, 'p')).toHaveLength(1)
  })

  it('never returns A for a memory an old MCP server rewrote as B', () => {
    db.updateMemoryContent(id, 'stub A', 1, NOW)
    expect(original()).toBe('full text A')
    oldUpsert('full text B')
    expect(original()).toBeNull()
    expect(byKey()).toEqual({ content: 'full text B', compressed: false })
    oldCompress('stub B', 1)
    expect(byKey()).toEqual({ content: 'full text B', compressed: false })
  })

  it('leaves a missing original missing when an old daemon moves L1 to L2', () => {
    oldCompress('stub A1', 1)
    db.rawExec('UPDATE memories SET original_content = NULL')
    oldCompress('stub A2', 2)
    expect(byKey()).toEqual({ content: 'stub A2', compressed: true })
  })
})
