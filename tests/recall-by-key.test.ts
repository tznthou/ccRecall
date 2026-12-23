// SPDX-License-Identifier: Apache-2.0
//
// Both injection hooks end with "recall_query a [key] for the full text".
// Until this file existed nothing checked that following that instruction
// works, and it did not: keys were never searchable, and every row was clipped
// to the same 150 characters the hook had already shown.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Database } from '../src/core/database.js'
import { MemoryService } from '../src/core/memory-service.js'
import { CompressionPipeline } from '../src/core/compression.js'
import { recallQueryHandler } from '../src/mcp/tools.js'

describe('recall_query by exact key', () => {
  let tmpDir: string
  let db: Database
  let svc: MemoryService
  let logPath: string
  let originalTelemetryPath: string | undefined

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ccrecall-by-key-'))
    db = new Database(path.join(tmpDir, 'test.db'))
    svc = new MemoryService(db)
    logPath = path.join(tmpDir, 'recall-query.log.jsonl')
    originalTelemetryPath = process.env.CCRECALL_RECALL_TELEMETRY_PATH
    process.env.CCRECALL_RECALL_TELEMETRY_PATH = logPath
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
    if (originalTelemetryPath === undefined) delete process.env.CCRECALL_RECALL_TELEMETRY_PATH
    else process.env.CCRECALL_RECALL_TELEMETRY_PATH = originalTelemetryPath
  })

  const save = (key: string | null, content: string, projectId: string | null): number =>
    db.saveMemory({
      sessionId: null, messageId: null, content, type: 'decision', confidence: 1, projectId, key,
    })
  const ask = (query: string, extra: { limit?: number; maxTokens?: number } = {}): string =>
    recallQueryHandler(db, svc, { query, projectId: 'proj-a', ...extra }).content[0].text

  // Longer than both the 150-char row cap and the 400-token default budget.
  const LONG = `${'記憶內容很長。'.repeat(100)}THE-CONCLUSION`

  it('returns the full text of a memory whose content never mentions its key', () => {
    save('wal-checkpoint-choice', LONG, 'proj-a')
    expect(ask('wal-checkpoint-choice')).toContain(LONG)
  })

  it('accepts the handle as the hooks print it', () => {
    save('wal-checkpoint-choice', LONG, 'proj-a')
    for (const q of ['[key: wal-checkpoint-choice]', '[wal-checkpoint-choice]', ' wal-checkpoint-choice ']) {
      expect(ask(q)).toContain(LONG)
    }
  })

  it('accepts underscore keys', () => {
    save('exception_catch_defeats_throw', LONG, 'proj-a')
    expect(ask('exception_catch_defeats_throw')).toContain(LONG)
  })

  it('finds a key from another project and says where it came from', () => {
    // SessionStart surfaces cross-project memories, so their handles must resolve.
    save('other-project-lesson', LONG, 'proj-b')
    const text = ask('other-project-lesson')
    expect(text).toContain(LONG)
    expect(text).toContain('proj-b')
  })

  it('lists every memory sharing the key: current project, then global, then others', () => {
    save('shared-key-name', 'from another project', 'proj-b')
    save('shared-key-name', 'from the global scope', null)
    save('shared-key-name', 'from this project', 'proj-a')
    const text = ask('shared-key-name')
    const at = ['from this project', 'from the global scope', 'from another project'].map(s => text.indexOf(s))
    expect(at.every(i => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('honours an explicit maxTokens and says the text was cut', () => {
    save('wal-checkpoint-choice', LONG, 'proj-a')
    const text = ask('wal-checkpoint-choice', { maxTokens: 200 })
    expect(text).toContain('記憶內容很長')
    expect(text).not.toContain('THE-CONCLUSION')
    expect(text).toContain('maxTokens')
  })

  const compressOnce = (): void => {
    db.rawExec(`UPDATE memories SET created_at = datetime('now', '-40 days'), last_accessed = NULL, access_count = 0`)
    expect(new CompressionPipeline(db, svc).runOnce().compressed).toBe(1)
  }
  const stored = (id: number) => db.rawAll<{
    content: string; original_content: string | null; compression_level: number
  }>(`SELECT content, original_content, compression_level FROM memories WHERE id = ${id}`)[0]

  // Two statements: the first fires the v28 trigger, which captures the text.
  const fakePreV28Compressed = (id: number, level: number): void => {
    db.rawExec(`UPDATE memories SET compression_level = ${level} WHERE id = ${id}`)
    db.rawExec(`UPDATE memories SET original_content = NULL WHERE id = ${id}`)
  }

  it('returns the original text of a compressed memory, at both levels', () => {
    const original = `Do X. ${'evidence '.repeat(60)}THE-REASON`
    const id = save('old-decision-key', original, 'proj-a')
    expect(ask('old-decision-key')).toContain('THE-REASON')
    expect(ask('old-decision-key')).not.toContain('compressed')

    for (const level of [1, 2]) {
      compressOnce()
      // Without this the case would also pass if nothing had been compressed.
      expect(stored(id).compression_level).toBe(level)
      expect(stored(id).content).not.toContain('THE-REASON')
      const text = ask('old-decision-key')
      expect(text, `level ${level}`).toContain(original)
      expect(text, `level ${level}`).not.toContain('compressed')
    }
  })

  // Rows compressed before v28 have no original. Unmarked, the clipped
  // sentence that is left reads as the whole memory.
  it('marks a compressed memory whose original text was never kept', () => {
    const id = save('old-decision-key', 'Do X. evidence...', 'proj-a')
    fakePreV28Compressed(id, 1)
    const text = ask('old-decision-key')
    expect(text).toContain('Do X. evidence...')
    expect(text).toContain('compressed: original text no longer stored')
  })

  it('does not pass a stub off as the original when an old L1 row moves to L2', () => {
    const id = save('old-decision-key', `Do X. ${'evidence '.repeat(16)}`, 'proj-a')
    fakePreV28Compressed(id, 1)
    compressOnce()
    expect(stored(id).compression_level).toBe(2)
    expect(stored(id).original_content).toBeNull()
    expect(ask('old-decision-key')).toContain('compressed: original text no longer stored')
  })

  // The triggers clear original_content when a row returns to level 0. This is
  // the reader's own guard, for a value that got there some other way.
  it('ignores a stale original on an uncompressed row, and replaces it at the next compression', () => {
    const current = `New text. ${'evidence '.repeat(60)}NEW-REASON`
    const id = save('old-decision-key', current, 'proj-a')
    db.rawExec(`UPDATE memories SET original_content = 'STALE-TEXT' WHERE id = ${id}`)
    expect(ask('old-decision-key')).toContain(current)
    expect(ask('old-decision-key')).not.toContain('STALE-TEXT')

    compressOnce()
    expect(stored(id).original_content).toBe(current)
    expect(ask('old-decision-key')).toContain(current)
  })

  it('returns a long original whole, and cuts it only when maxTokens is given', () => {
    save('old-decision-key', LONG, 'proj-a')
    compressOnce()
    expect(ask('old-decision-key')).toContain(LONG)

    const cut = ask('old-decision-key', { maxTokens: 200 })
    // More than the 150-character stub, so the cut was made in the original.
    expect(cut).toContain('記憶內容很長。'.repeat(20))
    expect(cut).not.toContain('THE-CONCLUSION')
    expect(cut).toContain('maxTokens')
    expect(cut).not.toContain('compressed')
  })

  it('does not match keyword search on a word only the original has', () => {
    save('old-decision-key', `Findable start. ${'evidence '.repeat(60)}zanzibar`, 'proj-a')
    expect(ask('zanzibar')).toContain('Findable start')
    compressOnce()
    expect(ask('old-decision-key')).toContain('zanzibar')
    expect(ask('zanzibar')).not.toContain('Findable start')
    expect(ask('findable')).toContain('Findable start')
  })

  it('marks only the compressed one when several memories share a key', () => {
    const id = save('shared-key-name', 'clipped body...', 'proj-a')
    save('shared-key-name', 'intact body', 'proj-b')
    fakePreV28Compressed(id, 2)
    const lines = ask('shared-key-name').split('\n')
    expect(lines.find(l => l.includes('clipped body'))).toContain('compressed')
    expect(lines.find(l => l.includes('intact body'))).not.toContain('compressed')
  })

  it('leaves keyword search alone when a bare word happens to be a key', () => {
    save('apache', 'unrelated body', 'proj-b')
    save(null, 'apache config lives here', 'proj-a')
    const text = ask('apache')
    expect(text).toContain('apache config lives here')
    expect(text).not.toContain('unrelated body')
  })

  it('falls through to keyword search when no key matches', () => {
    save('some-other-key', 'install better-sqlite3 from source', 'proj-a')
    expect(ask('better-sqlite3')).toContain('install better-sqlite3 from source')
  })

  it('counts a key lookup as an access and logs it as a hit', () => {
    const id = save('wal-checkpoint-choice', LONG, 'proj-a')
    ask('wal-checkpoint-choice')
    const row = db.rawAll<{ access_count: number }>(`SELECT access_count FROM memories WHERE id = ${id}`)[0]
    expect(row.access_count).toBe(1)
    expect(JSON.parse(readFileSync(logPath, 'utf8').trim()).hitCount).toBe(1)
  })
})
