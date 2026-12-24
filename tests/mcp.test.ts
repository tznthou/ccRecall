// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Database } from '../src/core/database.js'
import { MemoryService } from '../src/core/memory-service.js'
import type { Memory } from '../src/core/types.js'
import { recallQueryHandler, recallSaveHandler, formatMemories, recallContextHandler } from '../src/mcp/tools.js'
import { sessionParams } from './fixtures/helpers.js'

describe('MCP recall_query handler', () => {
  let tmpDir: string
  let db: Database
  let svc: MemoryService
  let originalTelemetryPath: string | undefined

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ccrecall-mcp-test-'))
    db = new Database(path.join(tmpDir, 'test.db'))
    svc = new MemoryService(db)
    // Redirect telemetry to tmp so tests never touch ~/.ccrecall/.
    originalTelemetryPath = process.env.CCRECALL_RECALL_TELEMETRY_PATH
    process.env.CCRECALL_RECALL_TELEMETRY_PATH = path.join(tmpDir, 'recall-query.log.jsonl')
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
    if (originalTelemetryPath === undefined) delete process.env.CCRECALL_RECALL_TELEMETRY_PATH
    else process.env.CCRECALL_RECALL_TELEMETRY_PATH = originalTelemetryPath
  })

  it('returns empty-result message when no memories match', () => {
    const result = recallQueryHandler(db, svc, { query: 'nonexistent', projectId: 'proj-a' })
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toContain('No memories found')
  })

  it('returns formatted memory on hit', () => {
    db.saveMemory({
      sessionId: null,
      messageId: null,
      content: 'Use Apache-2.0 license for ccRecall',
      type: 'decision',
      confidence: 0.9,
      projectId: 'proj-a',
    })
    const result = recallQueryHandler(db, svc, { query: 'Apache', projectId: 'proj-a' })
    expect(result.content[0].text).toContain('[decision]')
    expect(result.content[0].text).toContain('Apache-2.0')
    expect(result.content[0].text).toContain('conf 0.90')
  })

  it('honors limit parameter', () => {
    for (let i = 0; i < 5; i++) {
      db.saveMemory({
        sessionId: null,
        messageId: null,
        content: `test memory ${i} apache`,
        type: 'discovery',
        confidence: 1,
        projectId: 'proj-a',
      })
    }
    const result = recallQueryHandler(db, svc, { query: 'apache', limit: 2, projectId: 'proj-a' })
    const lines = result.content[0].text.split('\n').filter(Boolean)
    expect(lines.length).toBe(2)
  })

  it('defaults limit to 10 when not provided', () => {
    for (let i = 0; i < 15; i++) {
      db.saveMemory({
        sessionId: null,
        messageId: null,
        content: `memory ${i} keyword`,
        type: 'pattern',
        confidence: 1,
        projectId: 'proj-a',
      })
    }
    const result = recallQueryHandler(db, svc, { query: 'keyword', projectId: 'proj-a' })
    const lines = result.content[0].text.split('\n').filter(Boolean)
    expect(lines.length).toBe(10)
  })

  // Regression: MCP path bypassed appendRecallTelemetry in v0.3.2, leaving
  // recall-query.log.jsonl populated only by direct HTTP /memory/query calls.
  it('writes telemetry row on hit', () => {
    const logPath = path.join(tmpDir, 'recall-query.log.jsonl')
    const original = process.env.CCRECALL_RECALL_TELEMETRY_PATH
    process.env.CCRECALL_RECALL_TELEMETRY_PATH = logPath
    try {
      db.saveMemory({
        sessionId: null,
        messageId: null,
        content: 'apache license decision body',
        type: 'decision',
        confidence: 1,
        projectId: 'proj-a',
      })
      recallQueryHandler(db, svc, { query: 'apache', limit: 5, projectId: 'proj-a' })
      const lines = readFileSync(logPath, 'utf8').trim().split('\n')
      expect(lines.length).toBe(1)
      const row = JSON.parse(lines[0])
      expect(row.query).toBe('apache')
      expect(row.hitCount).toBe(1)
      expect(row.limit).toBe(5)
      expect(row.projectId).toBe('proj-a')
    } finally {
      if (original === undefined) delete process.env.CCRECALL_RECALL_TELEMETRY_PATH
      else process.env.CCRECALL_RECALL_TELEMETRY_PATH = original
    }
  })

  it('writes telemetry row with hitCount=0 on miss', () => {
    const logPath = path.join(tmpDir, 'recall-query.log.jsonl')
    const original = process.env.CCRECALL_RECALL_TELEMETRY_PATH
    process.env.CCRECALL_RECALL_TELEMETRY_PATH = logPath
    try {
      recallQueryHandler(db, svc, { query: 'nonexistent-zzzz', projectId: 'proj-a' })
      const lines = readFileSync(logPath, 'utf8').trim().split('\n')
      expect(lines.length).toBe(1)
      const row = JSON.parse(lines[0])
      expect(row.hitCount).toBe(0)
    } finally {
      if (original === undefined) delete process.env.CCRECALL_RECALL_TELEMETRY_PATH
      else process.env.CCRECALL_RECALL_TELEMETRY_PATH = original
    }
  })

  it('respects project isolation — only returns current-project memories', () => {
    db.saveMemory({
      sessionId: null,
      messageId: null,
      content: 'apache config lives in project alpha',
      type: 'decision',
      confidence: 1,
      projectId: 'proj-a',
    })
    db.saveMemory({
      sessionId: null,
      messageId: null,
      content: 'apache config lives in project beta',
      type: 'decision',
      confidence: 1,
      projectId: 'proj-b',
    })
    const result = recallQueryHandler(db, svc, { query: 'apache', projectId: 'proj-a' })
    expect(result.content[0].text).toContain('project alpha')
    expect(result.content[0].text).not.toContain('project beta')
  })
})

describe('formatMemories', () => {
  const baseMemory: Memory = {
    id: 1,
    sessionId: null,
    messageId: null,
    content: 'sample content',
    type: 'decision',
    confidence: 1,
    createdAt: '2026-04-17T00:00:00Z',
  }

  it('shows confidence when not 1', () => {
    const { text } = formatMemories([{ ...baseMemory, confidence: 0.85 }], 'q')
    expect(text).toBe('- [decision] (conf 0.85) sample content')
  })

  it('omits confidence when equal to 1', () => {
    const { text } = formatMemories([{ ...baseMemory, type: 'pattern' }], 'q')
    expect(text).toBe('- [pattern] sample content')
  })

  it('returns empty-result message for empty array', () => {
    expect(formatMemories([], 'missing').text).toBe('No memories found for: missing')
  })

  it('leaves short memories untouched when within budget', () => {
    const memories = [
      { ...baseMemory, id: 1, content: 'short one' },
      { ...baseMemory, id: 2, content: 'short two' },
    ]
    const { text, emittedIds } = formatMemories(memories, 'q')
    expect(text).not.toContain('…')
    expect(text).not.toContain('truncated')
    expect(text.split('\n').length).toBe(2)
    expect(emittedIds).toEqual([1, 2])
  })

  it('truncates a long single memory with ellipsis (per-row cap)', () => {
    const long = 'x'.repeat(500)
    const { text } = formatMemories([{ ...baseMemory, content: long }], 'q')
    expect(text).toContain('…')
    expect(text.length).toBeLessThan(long.length)
  })

  it('appends trailer when total budget exhausted', () => {
    const memories = Array.from({ length: 20 }, (_, i) => ({
      ...baseMemory,
      id: i + 1,
      content: `這是第 ${i} 筆記憶內容夠長用來吃掉 budget 快速累加的 CJK 文字片段`,
    }))
    const { text, emittedIds } = formatMemories(memories, 'q', 100)
    expect(text).toMatch(/\(\.\.\. \+\d+ more memories truncated\)/)
    expect(emittedIds.length).toBeLessThan(memories.length)
  })

  it('honors caller-supplied maxTokens override', () => {
    const memories = Array.from({ length: 20 }, (_, i) => ({
      ...baseMemory,
      id: i + 1,
      content: `這是第 ${i} 筆記憶內容夠長用來吃掉 budget 快速累加的 CJK 文字片段`,
    }))
    const defaultOut = formatMemories(memories, 'q')
    const biggerOut = formatMemories(memories, 'q', 2000)
    expect(biggerOut.emittedIds.length).toBeGreaterThan(defaultOut.emittedIds.length)
  })
})

describe('MCP recall_save handler', () => {
  let tmpDir: string
  let db: Database
  let svc: MemoryService
  let originalTelemetryPath: string | undefined

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ccrecall-mcp-save-'))
    db = new Database(path.join(tmpDir, 'test.db'))
    svc = new MemoryService(db)
    // One test in this block calls recallQueryHandler; redirect telemetry.
    originalTelemetryPath = process.env.CCRECALL_RECALL_TELEMETRY_PATH
    process.env.CCRECALL_RECALL_TELEMETRY_PATH = path.join(tmpDir, 'recall-query.log.jsonl')
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
    if (originalTelemetryPath === undefined) delete process.env.CCRECALL_RECALL_TELEMETRY_PATH
    else process.env.CCRECALL_RECALL_TELEMETRY_PATH = originalTelemetryPath
  })

  it('saves a memory and returns confirmation with id', () => {
    const result = recallSaveHandler(db, {
      content: 'ccRecall uses Apache-2.0 license',
      type: 'decision',
      confidence: 0.95,
    })
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toMatch(/Saved memory #\d+ \(type: decision\)/)
  })

  it('defaults confidence to 1 when not provided', () => {
    recallSaveHandler(db, { content: 'default conf test content', type: 'pattern' })
    const memories = db.queryMemories('default', 10)
    expect(memories).toHaveLength(1)
    expect(memories[0].confidence).toBe(1)
  })

  it('accepts null sessionId and messageId', () => {
    const result = recallSaveHandler(db, {
      content: 'orphan memory without origin',
      type: 'discovery',
      sessionId: null,
      messageId: null,
    })
    expect(result.isError).toBeUndefined()
  })

  it('persists memory queryable via recallQueryHandler', () => {
    recallSaveHandler(db, { content: 'searchable via mcp tool', type: 'discovery', projectId: 'proj-a' })
    const result = recallQueryHandler(db, svc, { query: 'searchable', projectId: 'proj-a' })
    expect(result.content[0].text).toContain('searchable via mcp tool')
    expect(result.content[0].text).toContain('[discovery]')
  })

  it('passes key to saveMemory for upsert', () => {
    recallSaveHandler(db, { content: 'v1', type: 'decision', key: 'my-key', projectId: 'proj-a' })
    recallSaveHandler(db, { content: 'v2', type: 'decision', key: 'my-key', projectId: 'proj-a' })
    expect(db.getMemoryCount()).toBe(1)
    const memories = db.queryMemories('v2', 10, 'proj-a')
    expect(memories).toHaveLength(1)
    expect(memories[0].content).toBe('v2')
    expect(memories[0].key).toBe('my-key')
  })

  it('auto-extracts topics from content into memory_topics', () => {
    db.upsertProject('proj-t', 'Topic Test')
    recallSaveHandler(db, {
      content: 'SQLite WAL mode requires checkpoint tuning',
      type: 'discovery',
      projectId: 'proj-t',
    })
    const rows = db.rawAll<{ topic_key: string }>(
      "SELECT topic_key FROM memory_topics ORDER BY topic_key",
    )
    const keys = rows.map(r => r.topic_key)
    expect(keys).toContain('sqlite')
    expect(keys).toContain('checkpoint')
  })

  it('skips topic extraction when no valid topics found', () => {
    const result = recallSaveHandler(db, {
      content: 'a b c',
      type: 'pattern',
    })
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text).toMatch(/Saved memory #\d+/)
  })

  describe('overwriting a key with text that yields no topics', () => {
    const topics = () => db.rawAll<{ topic_key: string }>(
      'SELECT topic_key FROM memory_topics ORDER BY topic_key',
    ).map(r => r.topic_key)
    const mapped = () => db.rawAll<{ topic_key: string; mention_count: number }>(
      "SELECT topic_key, mention_count FROM knowledge_map WHERE project_id = 'proj-t' ORDER BY topic_key",
    ).map(r => [r.topic_key, r.mention_count])
    const save = (content: string, key: string, origin: 'explicit' | 'agent-inferred' = 'explicit') => {
      const result = recallSaveHandler(db, { content, type: 'decision', key, projectId: 'proj-t', origin })
      expect(result.isError).toBeUndefined()
    }

    beforeEach(() => db.upsertProject('proj-t', 'Topic Test'))

    it('drops the old topics and stops counting them in knowledge_map', () => {
      save('sqlite checkpoint', 'k')
      save('sqlite', 'other')
      expect(mapped()).toEqual([['checkpoint', 1], ['sqlite', 2]])

      save('a b c', 'k')

      // What is left belongs to the other memory.
      expect(topics()).toEqual(['sqlite'])
      expect(mapped()).toEqual([['sqlite', 1]])
    })

    it('keeps the topics when the overwrite was refused', () => {
      // An extraction never replaces a memory the user wrote by hand, so the
      // text the topics describe is still there.
      save('sqlite checkpoint', 'k')
      save('a b c', 'k', 'agent-inferred')

      expect(topics()).toEqual(['checkpoint', 'sqlite'])
      expect(mapped()).toEqual([['checkpoint', 1], ['sqlite', 1]])
    })
  })
})

describe('MCP recall_context handler', () => {
  let tmpDir: string
  let db: Database
  let svc: MemoryService

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ccrecall-mcp-ctx-'))
    db = new Database(path.join(tmpDir, 'test.db'))
    svc = new MemoryService(db)
    db.upsertProject('proj-a', 'Project A')
    db.indexSession(sessionParams({ sessionId: 'sess-1', projectId: 'proj-a' }))
    db.saveSessionTopics('sess-1', 'proj-a', ['typescript', 'mcp', 'sqlite'])
    const m1 = db.saveMemory({ sessionId: 'sess-1', messageId: null, content: 'use vitest', type: 'decision', confidence: 0.9 })
    const m2 = db.saveMemory({ sessionId: 'sess-1', messageId: null, content: 'prefer FTS5', type: 'pattern' })
    db.saveMemoryTopics(m1, 'proj-a', ['typescript'])
    db.saveMemoryTopics(m2, 'proj-a', ['sqlite'])
    db.rebuildKnowledgeMap('proj-a')
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('returns clusters for matched topics', () => {
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['typescript', 'sqlite'] })
    expect(r.isError).toBeUndefined()
    expect(r.content[0].text).toContain('## Topic: typescript')
    expect(r.content[0].text).toContain('## Topic: sqlite')
    expect(r.content[0].text).toContain('use vitest')
    expect(r.content[0].text).toContain('prefer FTS5')
  })

  it('shows depth label based on mention count', () => {
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['typescript'] })
    // typescript: 1 session mention + 1 memory mention = 2 → medium
    expect(r.content[0].text).toContain('medium,')
  })

  it('reports unmatched keywords', () => {
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['typescript', 'unknownxyz'] })
    expect(r.content[0].text).toContain('## Topic: typescript')
    expect(r.content[0].text).toContain('No topic match for: unknownxyz')
  })

  it('falls back to FTS when no topic matches', () => {
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['vitest'] })
    // vitest 不是 topic，但 memory content 包含 "vitest"
    expect(r.content[0].text).toContain('FTS fallback')
    expect(r.content[0].text).toContain('use vitest')
  })

  it('returns empty-result message when nothing matches at all', () => {
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['absolutelyzzzzz'] })
    expect(r.content[0].text).toContain('No relevant memories')
  })

  it('respects project isolation', () => {
    db.upsertProject('proj-b', 'Project B')
    const r = recallContextHandler(db, svc, { projectId: 'proj-b', keywords: ['typescript'] })
    // proj-b has no topics at all, no memories → should be empty or fallback empty
    expect(r.content[0].text).toContain('No relevant memories')
  })

  it('normalizes keywords (e.g. TypeScript → typescript)', () => {
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['TypeScript'] })
    expect(r.content[0].text).toContain('## Topic: typescript')
  })

  it('respects memoryLimit', () => {
    // 先清掉原本的 memories 與 topics，避免干擾
    db.rawExec("DELETE FROM memories; DELETE FROM memory_topics")
    for (let i = 0; i < 10; i++) {
      const mid = db.saveMemory({ sessionId: 'sess-1', messageId: null, content: `mem ${i} content`, type: 'decision' })
      db.saveMemoryTopics(mid, 'proj-a', ['typescript'])
    }
    db.rebuildKnowledgeMap('proj-a')
    const r = recallContextHandler(db, svc, { projectId: 'proj-a', keywords: ['typescript'], memoryLimit: 3 })
    const memLines = r.content[0].text.split('\n').filter(l => l.startsWith('- ['))
    expect(memLines.length).toBe(3)
  })
})
