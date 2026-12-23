// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import BetterSqlite3 from 'better-sqlite3'
import { Database } from '../src/core/database'

/**
 * v28 — memories.original_content, the text compression is about to overwrite.
 * Rows compressed earlier stay NULL: their text is already gone, and copying the
 * stub would present it as the original.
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

const ALL = 'SELECT * FROM memories ORDER BY id'

describe('migration v28', () => {
  it('adds a nullable column to a pre-v28 database and leaves every row as it was', () => {
    const seed = new Database(dbPath)
    seed.saveMemory({ sessionId: null, messageId: null, content: 'whole', type: 'decision', key: 'a' })
    seed.saveMemory({ sessionId: null, messageId: null, content: 'stub...', type: 'decision', key: 'b' })
    seed.rawExec("UPDATE memories SET compression_level = 1 WHERE key = 'b'")
    seed.close()
    rewind('ALTER TABLE memories DROP COLUMN original_content')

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
})
