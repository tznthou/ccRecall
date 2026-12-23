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

  // Compression overwrites content in place, so for an old memory "everything
  // stored" is a clipped sentence. Unmarked, it reads as the whole memory.
  it('marks a compressed memory, whose original text is gone', () => {
    save('old-decision-key', `Do X. ${'evidence '.repeat(60)}THE-REASON`, 'proj-a')
    expect(ask('old-decision-key')).toContain('THE-REASON')
    expect(ask('old-decision-key')).not.toContain('compressed')

    const pipeline = new CompressionPipeline(db, svc)
    for (const level of [1, 2]) {
      db.rawExec(`UPDATE memories SET created_at = datetime('now', '-40 days'), last_accessed = NULL, access_count = 0`)
      expect(pipeline.runOnce().compressed).toBe(1)
      const text = ask('old-decision-key')
      expect(text, `level ${level}`).not.toContain('THE-REASON')
      expect(text, `level ${level}`).toContain('compressed: original text no longer stored')
    }
  })

  it('marks only the compressed one when several memories share a key', () => {
    const id = save('shared-key-name', 'clipped body...', 'proj-a')
    save('shared-key-name', 'intact body', 'proj-b')
    db.rawExec(`UPDATE memories SET compression_level = 2 WHERE id = ${id}`)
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
