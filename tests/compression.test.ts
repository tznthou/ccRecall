// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import BetterSqlite3 from 'better-sqlite3'
import { Database } from '../src/core/database'
import type { CompressionCandidate } from '../src/core/database'
import { MemoryService } from '../src/core/memory-service'
import { CompressionPipeline, planTransition, truncate } from '../src/core/compression'

let tmpDir: string
let db: Database
let svc: MemoryService
let pipe: CompressionPipeline

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-compress-'))
  db = new Database(path.join(tmpDir, 'test.db'))
  svc = new MemoryService(db)
  pipe = new CompressionPipeline(db, svc)
})

afterEach(async () => {
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

function candidate(overrides: Partial<CompressionCandidate> = {}): CompressionCandidate {
  return {
    id: 1,
    sessionId: null,
    content: 'body',
    compressionLevel: 0,
    accessCount: 0,
    ageDays: 0,
    effectiveConfidence: 1,
    sessionExists: false,
    ...overrides,
  }
}

describe('truncate()', () => {
  it('returns input unchanged when within limit', () => {
    expect(truncate('hello', 10)).toBe('hello')
    expect(truncate('hello', 5)).toBe('hello')
  })

  it('appends ellipsis when over limit', () => {
    expect(truncate('hello world', 5)).toBe('hello...')
  })

  it('trims trailing whitespace before ellipsis', () => {
    expect(truncate('hello     world', 7)).toBe('hello...')
  })
})

describe('planTransition() — L0 → L1 gates', () => {
  it('compresses L0 when age >= 7d, access < 2, effective < 0.5', () => {
    const a = planTransition(candidate({
      ageDays: 10, accessCount: 0, effectiveConfidence: 0.3, content: 'raw content',
    }))
    expect(a.kind).toBe('compress')
    if (a.kind === 'compress') expect(a.toLevel).toBe(1)
  })

  it('skips L0 when age < 7d', () => {
    const a = planTransition(candidate({ ageDays: 5, effectiveConfidence: 0.1 }))
    expect(a.kind).toBe('skip')
  })

  it('skips L0 when access_count >= 2 (active memory)', () => {
    const a = planTransition(candidate({
      ageDays: 30, accessCount: 2, effectiveConfidence: 0.1,
    }))
    expect(a.kind).toBe('skip')
  })

  it('skips L0 when effective_confidence >= 0.5 (still useful)', () => {
    const a = planTransition(candidate({ ageDays: 30, effectiveConfidence: 0.6 }))
    expect(a.kind).toBe('skip')
  })
})

describe('planTransition() — L1 → L2 gates', () => {
  it('compresses L1 when age >= 30d and access < 4', () => {
    const a = planTransition(candidate({
      compressionLevel: 1, ageDays: 40, accessCount: 1, content: 'summary text',
    }))
    expect(a.kind).toBe('compress')
    if (a.kind === 'compress') expect(a.toLevel).toBe(2)
  })

  it('skips L1 when age < 30d', () => {
    const a = planTransition(candidate({ compressionLevel: 1, ageDays: 20 }))
    expect(a.kind).toBe('skip')
  })

  it('skips L1 when access_count >= 4 (frequently used)', () => {
    const a = planTransition(candidate({
      compressionLevel: 1, ageDays: 40, accessCount: 4,
    }))
    expect(a.kind).toBe('skip')
  })
})

describe('planTransition() — L2 → delete gates', () => {
  it('deletes L2 session-backed memory when age >= 60d, access = 0, session exists', () => {
    const a = planTransition(candidate({
      compressionLevel: 2, ageDays: 70, accessCount: 0,
      sessionId: 'sess-1', sessionExists: true,
    }))
    expect(a.kind).toBe('delete')
  })

  it('skips L2 manual memory even at age >= 60d (auto-delete session-backed only)', () => {
    const a = planTransition(candidate({
      compressionLevel: 2, ageDays: 70, accessCount: 0,
      sessionId: null, sessionExists: false,
    }))
    expect(a.kind).toBe('skip')
  })

  it('skips L2 orphan (sessionId present but session row deleted) — preserves last copy', () => {
    const a = planTransition(candidate({
      compressionLevel: 2, ageDays: 70, accessCount: 0,
      sessionId: 'sess-gone', sessionExists: false,
    }))
    expect(a.kind).toBe('skip')
  })

  it('skips L2 with access_count > 0', () => {
    const a = planTransition(candidate({
      compressionLevel: 2, ageDays: 70, accessCount: 1,
      sessionId: 'sess-1', sessionExists: true,
    }))
    expect(a.kind).toBe('skip')
  })

  it('skips L2 when age < 60d', () => {
    const a = planTransition(candidate({
      compressionLevel: 2, ageDays: 45, accessCount: 0,
      sessionId: 'sess-1', sessionExists: true,
    }))
    expect(a.kind).toBe('skip')
  })
})

describe('planTransition() — L1 content source', () => {
  it('truncates its own content to 150 chars for session-backed L1', () => {
    const content = 'original knowledge ' + 'k'.repeat(300)
    const a = planTransition(candidate({
      ageDays: 10, effectiveConfidence: 0.3, sessionId: 'sess-1', sessionExists: true, content,
    }))
    expect(a).toEqual({ kind: 'compress', toLevel: 1, newContent: content.slice(0, 150) + '...' })
  })

  it('truncates its own content to 150 chars for manual memory L1', () => {
    const longContent = 'a'.repeat(400)
    const a = planTransition(candidate({
      ageDays: 10, effectiveConfidence: 0.3, sessionId: null,
      content: longContent,
    }))
    expect(a.kind).toBe('compress')
    if (a.kind === 'compress') {
      expect(a.newContent.endsWith('...')).toBe(true)
      expect(a.newContent.length).toBeLessThanOrEqual(153)
    }
  })

  it('keeps content that already fits the L1 budget', () => {
    const a = planTransition(candidate({
      ageDays: 10, effectiveConfidence: 0.3, sessionId: 'sess-1', sessionExists: true, content: 'short fact',
    }))
    expect(a).toEqual({ kind: 'compress', toLevel: 1, newContent: 'short fact' })
  })
})

describe('planTransition() — L2 content source', () => {
  it('truncates its own content to 80 chars for session-backed L2', () => {
    const content = 'original knowledge ' + 'k'.repeat(131) + '...'
    const a = planTransition(candidate({
      compressionLevel: 1, ageDays: 40, accessCount: 1, sessionId: 'sess-1', sessionExists: true, content,
    }))
    expect(a).toEqual({ kind: 'compress', toLevel: 2, newContent: content.slice(0, 80) + '...' })
  })

  it('truncates its own content to 80 chars for manual memory L2', () => {
    const long = 'm'.repeat(200)
    const a = planTransition(candidate({
      compressionLevel: 1, ageDays: 40, sessionId: null,
      content: long,
    }))
    expect(a.kind).toBe('compress')
    if (a.kind === 'compress') {
      expect(a.newContent.endsWith('...')).toBe(true)
      expect(a.newContent.length).toBeLessThanOrEqual(83)
    }
  })
})

describe('getCompressionCandidates() and planTransition() agree at every threshold', () => {
  const NOW = Date.parse('2026-01-01T00:00:00Z')
  const DAY = 86_400_000
  const SECOND = 1 / 86_400 // in days

  let clock: BetterSqlite3.Database

  // Landing exactly on a threshold needs a clock that does not move and a
  // confidence that does not decay. Everything else is SQLite's own behaviour.
  beforeEach(() => {
    clock = new BetterSqlite3(':memory:')
    const julianday = clock.prepare('SELECT julianday(?)').pluck()
    const raw = db['db']
    raw.function('julianday', { deterministic: true }, (t: unknown) =>
      julianday.get(t === 'now' ? new Date(NOW).toISOString() : t))
    // Must take one argument: SQLite picks functions by argument count.
    raw.function('exp', { deterministic: true }, (x: unknown) => (x === null ? null : 1))
    db.upsertProject('p', 'P')
    db.rawExec(`INSERT INTO sessions (id, project_id, file_path) VALUES ('s', 'p', '/tmp/s.jsonl')`)
  })

  afterEach(() => { clock.close() })

  // Expected values are written out rather than taken from the constants, so
  // this also fails if a shared value is changed by accident.
  it.each([
    // level, age (days), access, confidence, session, expected
    [0, 7, 1, 0.49, null, 'compress'],
    [0, 7 - SECOND, 1, 0.49, null, 'skip'],
    [0, 7 + SECOND, 1, 0.49, null, 'compress'],
    [0, 7, 2, 0.49, null, 'skip'],
    [0, 7, 1, 0.5, null, 'skip'],
    [0, 7, 1, 0.499999, null, 'compress'],
    [1, 30, 3, 1, null, 'compress'],
    [1, 30 - SECOND, 3, 1, null, 'skip'],
    [1, 30 + SECOND, 3, 1, null, 'compress'],
    [1, 30, 4, 1, null, 'skip'],
    [2, 60, 0, 1, 's', 'delete'],
    [2, 60 - SECOND, 0, 1, 's', 'skip'],
    [2, 60 + SECOND, 0, 1, 's', 'delete'],
    [2, 60, 1, 1, 's', 'skip'],
    [2, 60, 0, 1, null, 'skip'],
    [2, 60, 0, 1, 'gone', 'skip'],
  ] as const)('L%i, age %d, access %i, confidence %d, session %s → %s', (
    level, ageDays, accessCount, confidence, sessionId, expected,
  ) => {
    const id = db.saveMemory({ sessionId: null, messageId: null, type: 'decision', content: 'body' })
    db['db'].prepare(`
      UPDATE memories SET compression_level = ?, created_at = ?, access_count = ?, confidence = ?, session_id = ?
      WHERE id = ?
    `).run(level, new Date(NOW - Math.round(ageDays * DAY)).toISOString(), accessCount, confidence, sessionId, id)

    const planned = planTransition(candidate({
      id, compressionLevel: level, ageDays, accessCount, effectiveConfidence: confidence,
      sessionId, sessionExists: sessionId === 's',
    }))
    const selected = db.getCompressionCandidates(10)

    expect(planned.kind).toBe(expected)
    expect(selected.map(c => c.id)).toEqual(expected === 'skip' ? [] : [id])
    // What SQL computed leads to the same decision as the values set above.
    for (const c of selected) expect(planTransition(c)).toEqual(planned)
  })
})

describe('CompressionPipeline.runOnce() — a save lands after the candidates are read', () => {
  /** The MCP server is another process, so it can write between the pipeline's
   *  read and its update. */
  function afterCandidatesRead(write: () => void): void {
    const read = db.getCompressionCandidates.bind(db)
    vi.spyOn(db, 'getCompressionCandidates').mockImplementationOnce((limit) => {
      const rows = read(limit)
      write()
      return rows
    })
  }
  const save = (content: string, sessionId: string | null = null) => db.saveMemory({
    sessionId, messageId: null, type: 'decision', content, confidence: 0.3, projectId: 'p', key: 'k',
  })
  const rowOf = (id: number) => db.rawAll<{
    content: string; compression_level: number; original_content: string | null
  }>(`SELECT content, compression_level, original_content FROM memories WHERE id = ${id}`)[0]

  it('does not write the stub of the old text over the new text', () => {
    const id = save('old text ' + 'x'.repeat(300))
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)
    afterCandidatesRead(() => save('new text'))

    expect(pipe.runOnce()).toEqual({ scanned: 1, compressed: 0, deleted: 0, skipped: 1, errors: 0 })
    expect(rowOf(id)).toEqual({ content: 'new text', compression_level: 0, original_content: null })
  })

  it('leaves the row alone when only its level changed', () => {
    // Short enough that the stub equals the text, so content alone still matches.
    const id = save('short')
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)
    afterCandidatesRead(() => db.rawExec(`UPDATE memories SET compression_level = 2 WHERE id = ${id}`))

    expect(pipe.runOnce()).toMatchObject({ compressed: 0, skipped: 1 })
    expect(rowOf(id).compression_level).toBe(2)
  })

  function addSessions(...ids: string[]): void {
    db.upsertProject('p', 'P')
    for (const s of ids) {
      db.rawExec(`INSERT INTO sessions (id, project_id, file_path, summary_text)
                  VALUES ('${s}', 'p', '/tmp/${s}.jsonl', 'summary of ${s}')`)
    }
  }
  /** Old enough to be deleted on the next pass. */
  function saveExpired(content: string, sessionId: string): number {
    const id = save(content, sessionId)
    db.rawExec(`UPDATE memories SET compression_level = 2, created_at = datetime('now', '-70 days') WHERE id = ${id}`)
    return id
  }

  it('does not compress a memory that was re-saved under another session', () => {
    addSessions('s1', 's2')
    const id = save('same text', 's1')
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)
    // Level stays 0 and the text is identical: only the session tells them apart.
    afterCandidatesRead(() => save('same text', 's2'))

    expect(pipe.runOnce()).toEqual({ scanned: 1, compressed: 0, deleted: 0, skipped: 1, errors: 0 })
    expect(rowOf(id)).toEqual({ content: 'same text', compression_level: 0, original_content: null })
  })

  it('does not delete a memory that was just rewritten', () => {
    addSessions('s')
    const id = saveExpired('old text', 's')
    afterCandidatesRead(() => save('new text', 's'))

    expect(pipe.runOnce()).toEqual({ scanned: 1, compressed: 0, deleted: 0, skipped: 1, errors: 0 })
    expect(rowOf(id).content).toBe('new text')
  })

  it('does not delete a memory that was just saved again with the same text', () => {
    addSessions('s')
    const id = saveExpired('same text', 's')
    afterCandidatesRead(() => save('same text', 's'))

    expect(pipe.runOnce()).toEqual({ scanned: 1, compressed: 0, deleted: 0, skipped: 1, errors: 0 })
    expect(rowOf(id)).toMatchObject({ content: 'same text', compression_level: 0 })
  })

  it('does not delete a memory whose session changed', () => {
    addSessions('s1', 's2')
    const id = saveExpired('same text', 's1')
    // Raw SQL because a save also resets the level, which would hide this check.
    afterCandidatesRead(() => db.rawExec(`UPDATE memories SET session_id = 's2' WHERE id = ${id}`))

    expect(pipe.runOnce()).toEqual({ scanned: 1, compressed: 0, deleted: 0, skipped: 1, errors: 0 })
    expect(rowOf(id).content).toBe('same text')
  })
})

describe('CompressionPipeline.runOnce() — end-to-end', () => {
  it('compresses an L0 memory to L1 and updates FTS', () => {
    const id = db.saveMemory({
      sessionId: null, messageId: null, type: 'decision',
      content: 'sentinel ' + 'x'.repeat(300),
      confidence: 0.3,
    })
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)

    const stats = pipe.runOnce()
    expect(stats.compressed).toBe(1)
    expect(stats.deleted).toBe(0)

    const row = db.rawAll<{
      content: string; compression_level: number; compressed_at: string | null
    }>(
      `SELECT content, compression_level, compressed_at FROM memories WHERE id = ${id}`,
    )[0]
    expect(row.compression_level).toBe(1)
    expect(row.compressed_at).not.toBeNull()
    expect(row.content.length).toBeLessThanOrEqual(153)
  })

  it('deletes L2 session-backed memory when age > 60d and access = 0', () => {
    db.upsertProject('p-del', 'P')
    db.rawExec(`
      INSERT INTO sessions (id, project_id, file_path) VALUES ('s-del', 'p-del', '/tmp/del.jsonl')
    `)
    const id = db.saveMemory({
      sessionId: 's-del', messageId: null, type: 'decision', content: 'old',
    })
    db.rawExec(`
      UPDATE memories SET compression_level = 2, created_at = datetime('now', '-70 days'), access_count = 0 WHERE id = ${id}
    `)

    const stats = pipe.runOnce()
    expect(stats.deleted).toBe(1)
    expect(db.getMemoryCount()).toBe(0)
  })

  it('does NOT delete manual memory even at L2 age > 60d', () => {
    const id = db.saveMemory({
      sessionId: null, messageId: null, type: 'preference', content: 'user policy',
    })
    db.rawExec(`
      UPDATE memories SET compression_level = 2, created_at = datetime('now', '-70 days'), access_count = 0 WHERE id = ${id}
    `)

    const stats = pipe.runOnce()
    // Manual memory is filtered out of scan by the session_id IS NOT NULL gate
    // in getCompressionCandidates — never reaches planTransition.
    expect(stats.deleted).toBe(0)
    expect(stats.scanned).toBe(0)
    expect(db.getMemoryCount()).toBe(1)
  })

  it('does NOT delete orphan L2 memory (session row gone) — integration', () => {
    db.upsertProject('p-orph', 'P')
    db.rawExec(`
      INSERT INTO sessions (id, project_id, file_path) VALUES ('s-orph', 'p-orph', '/tmp/o.jsonl')
    `)
    const id = db.saveMemory({
      sessionId: 's-orph', messageId: null, type: 'decision', content: 'dangling',
    })
    db.rawExec(`
      UPDATE memories SET compression_level = 2, created_at = datetime('now', '-70 days'), access_count = 0 WHERE id = ${id}
    `)
    db.rawExec(`DELETE FROM sessions WHERE id = 's-orph'`)

    const stats = pipe.runOnce()
    expect(stats.deleted).toBe(0)
    expect(db.getMemoryCount()).toBe(1)
  })

  it('leaves fresh memories untouched (pre-filtered out of scan by age < 7d)', () => {
    db.saveMemory({
      sessionId: null, messageId: null, type: 'decision', content: 'fresh', confidence: 0.9,
    })
    const stats = pipe.runOnce()
    expect(stats.compressed).toBe(0)
    expect(stats.deleted).toBe(0)
    expect(stats.scanned).toBe(0)
  })

  it('respects batchSize limit', () => {
    for (let i = 0; i < 5; i++) {
      const id = db.saveMemory({
        sessionId: null, messageId: null, type: 'decision',
        content: `dup ${i} ` + 'x'.repeat(300), confidence: 0.2,
      })
      db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)
    }
    const stats = pipe.runOnce({ batchSize: 3 })
    expect(stats.scanned).toBe(3)
  })

  it('does NOT stall on permanently-ineligible head rows — reaches eligible tail', () => {
    // Fill head with L0 memories that can never transition (access_count >= 2
    // locks them out of L1 forever).
    for (let i = 0; i < 10; i++) {
      const id = db.saveMemory({
        sessionId: null, messageId: null, type: 'decision',
        content: `locked ${i}`, confidence: 0.2,
      })
      db.rawExec(`
        UPDATE memories SET created_at = datetime('now', '-30 days'), access_count = 5 WHERE id = ${id}
      `)
    }
    // Then one eligible row
    const target = db.saveMemory({
      sessionId: null, messageId: null, type: 'decision',
      content: 'compress-me ' + 'x'.repeat(300), confidence: 0.2,
    })
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${target}`)

    const stats = pipe.runOnce({ batchSize: 3 })
    expect(stats.scanned).toBe(1)
    expect(stats.compressed).toBe(1)
    const row = db.rawAll<{ compression_level: number }>(
      `SELECT compression_level FROM memories WHERE id = ${target}`,
    )[0]
    expect(row.compression_level).toBe(1)
  })

  /** Runs one pass that takes the row to `level`, and returns what it stored. */
  function compressTo(level: 1 | 2, id: number) {
    const days = level === 1 ? 10 : 40
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-${days} days') WHERE id = ${id}`)
    expect(pipe.runOnce()).toMatchObject({ compressed: 1, errors: 0 })
    const row = db.rawAll<{ content: string; compression_level: number; original_content: string | null }>(
      `SELECT content, compression_level, original_content FROM memories WHERE id = ${id}`,
    )[0]
    expect(row.compression_level).toBe(level)
    return row
  }

  it.each([
    ['summary and intent', "'canonical summary'", "'canonical intent'"],
    ['summary but no intent', "'canonical summary'", 'NULL'],
    ['neither summary nor intent', 'NULL', 'NULL'],
  ])('a lone session-backed memory keeps its own text through L1 and L2 — session has %s', (_, summary, intent) => {
    db.upsertProject('p1', 'P')
    db.rawExec(`
      INSERT INTO sessions (id, project_id, file_path, summary_text, intent_text)
      VALUES ('s1', 'p1', '/tmp/s.jsonl', ${summary}, ${intent})
    `)
    const original = 'verbose original content ' + 'z'.repeat(200)
    const id = db.saveMemory({
      sessionId: 's1', messageId: null, type: 'decision', content: original, confidence: 0.2,
    })

    const l1 = compressTo(1, id)
    expect(l1.content).not.toBe('canonical summary')
    expect(l1.content).toBe(original.slice(0, 150) + '...')
    expect(l1.original_content).toBe(original)

    const l2 = compressTo(2, id)
    expect(l2.content).not.toBe('canonical intent')
    expect(l2.content).not.toBe('canonical summary')
    expect(l2.content).toBe(original.slice(0, 80) + '...')
    expect(l2.original_content).toBe(original)
  })

  it('a text between the two budgets is unchanged at L1, shortened at L2, and recoverable at both', () => {
    const original = 'fits the first budget but not the second ' + 'm'.repeat(79)
    expect(original).toHaveLength(120)
    const id = db.saveMemory({
      sessionId: null, messageId: null, type: 'decision', content: original, confidence: 0.2, key: 'mid',
    })
    const byKey = () => db.getMemoriesByKey('mid', '', 1)[0]

    const l1 = compressTo(1, id)
    expect(l1.content).toBe(original)
    expect(l1.original_content).toBe(original)
    expect(byKey()).toMatchObject({ content: original, compressed: false })

    const l2 = compressTo(2, id)
    expect(l2.content).toBe(original.slice(0, 80) + '...')
    expect(l2.original_content).toBe(original)
    expect(byKey()).toMatchObject({ content: original, compressed: false })
  })

  it('two memories sharing a session compress to DISTINCT content, not collapsed duplicates', () => {
    db.upsertProject('p4', 'P')
    db.rawExec(`
      INSERT INTO sessions (id, project_id, file_path, summary_text, intent_text)
      VALUES ('s4', 'p4', '/tmp/s4.jsonl', 'shared session summary', 'shared session intent')
    `)
    db.saveMemory({
      sessionId: 's4', messageId: null, type: 'discovery',
      content: 'first distinct discovery ' + 'a'.repeat(200), confidence: 0.2,
    })
    db.saveMemory({
      sessionId: 's4', messageId: null, type: 'pattern',
      content: 'second distinct pattern ' + 'b'.repeat(200), confidence: 0.2,
    })
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE session_id = 's4'`)

    const stats = pipe.runOnce()
    expect(stats.compressed).toBe(2)

    const rows = db.rawAll<{ id: number; content: string }>(
      `SELECT id, content FROM memories WHERE session_id = 's4' ORDER BY id`,
    )
    expect(rows[0].content).not.toBe(rows[1].content)
    expect(rows[0].content).not.toBe('shared session summary')
    expect(rows[1].content).not.toBe('shared session summary')
    expect(rows[0].content.startsWith('first distinct discovery')).toBe(true)
    expect(rows[1].content.startsWith('second distinct pattern')).toBe(true)

    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-40 days') WHERE session_id = 's4'`)
    expect(pipe.runOnce().compressed).toBe(2)
    const l2 = db.rawAll<{ content: string }>(
      `SELECT content FROM memories WHERE session_id = 's4' ORDER BY id`,
    )
    expect(l2.map(r => r.content)).toEqual([
      ('first distinct discovery ' + 'a'.repeat(200)).slice(0, 80) + '...',
      ('second distinct pattern ' + 'b'.repeat(200)).slice(0, 80) + '...',
    ])
  })

  it('session-backed memory with deleted session row is truncated like any other', () => {
    db.upsertProject('p2', 'P')
    db.rawExec(`
      INSERT INTO sessions (id, project_id, file_path) VALUES ('s2', 'p2', '/tmp/s.jsonl')
    `)
    const id = db.saveMemory({
      sessionId: 's2', messageId: null, type: 'decision',
      content: 'ghost session content ' + 'w'.repeat(200), confidence: 0.2,
    })
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)
    // Simulate orphaned memory: sessions row deleted manually.
    db.rawExec(`DELETE FROM sessions WHERE id = 's2'`)

    const stats = pipe.runOnce()
    expect(stats.compressed).toBe(1)
    const row = db.rawAll<{ content: string }>(`SELECT content FROM memories WHERE id = ${id}`)[0]
    expect(row.content.endsWith('...')).toBe(true)
  })

  it('compressed memory remains searchable via memories_au FTS trigger', () => {
    db.upsertProject('p3', 'P')
    db.rawExec(`
      INSERT INTO sessions (id, project_id, file_path, summary_text)
      VALUES ('s3', 'p3', '/tmp/s.jsonl', 'beacon keyword here')
    `)
    const id = db.saveMemory({
      sessionId: 's3', messageId: null, type: 'decision',
      content: 'original detail ' + 'y'.repeat(200) + ' tailword', confidence: 0.2,
    })
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-10 days') WHERE id = ${id}`)

    pipe.runOnce()
    expect(db.queryMemories('original', 10).length).toBe(1)
    expect(db.queryMemories('tailword', 10).length).toBe(0)
    expect(db.queryMemories('beacon', 10).length).toBe(0)
  })
})
