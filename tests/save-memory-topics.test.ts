// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Database } from '../src/core/database.js'
import type { MemoryOrigin } from '../src/core/database.js'
import { recallSaveHandler } from '../src/mcp/tools.js'
import { extractTopicsFromContent } from '../src/core/topic-extractor.js'

/**
 * recall_save stores a memory and the topics of its text. Whatever happens, the
 * topics have to describe the text that is stored now, because topic matching
 * decides which memories get injected.
 */

const PROJECT = 'proj-t'

let tmpDir: string
let dbPath: string
let db: Database

type SaveOptions = { projectId?: string | null; sessionId?: string; origin?: MemoryOrigin }

function save(content: string, key: string | undefined, opts: SaveOptions = {}, conn = db) {
  return recallSaveHandler(conn, { content, type: 'decision', key, projectId: PROJECT, ...opts })
}

function topics(): string[] {
  return db.rawAll<{ topic_key: string }>(
    'SELECT topic_key FROM memory_topics ORDER BY topic_key',
  ).map(r => r.topic_key)
}

function mapped(): Array<[string, number]> {
  return db.rawAll<{ topic_key: string; mention_count: number }>(
    `SELECT topic_key, mention_count FROM knowledge_map WHERE project_id = '${PROJECT}' ORDER BY topic_key`,
  ).map(r => [r.topic_key, r.mention_count])
}

function contents(): string[] {
  return db.rawAll<{ content: string }>('SELECT content FROM memories ORDER BY id').map(r => r.content)
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ccrecall-save-topics-'))
  dbPath = path.join(tmpDir, 'test.db')
  db = new Database(dbPath)
  db.upsertProject(PROJECT, 'Topic Test')
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('recall_save keeps topics in step with the stored text', () => {
  it('drops the old topics when the new text yields none', () => {
    save('sqlite checkpoint', 'k')
    save('sqlite', 'other')
    expect(mapped()).toEqual([['checkpoint', 1], ['sqlite', 2]])

    expect(save('a b c', 'k').isError).toBeUndefined()

    // What is left belongs to the other memory.
    expect(topics()).toEqual(['sqlite'])
    expect(mapped()).toEqual([['sqlite', 1]])
  })

  it('takes text and topics from the same save when two connections overwrite one key', () => {
    save('original', 'k')
    const other = new Database(dbPath)
    try {
      // The other save has to run on this thread, so it must not sit out the
      // full 5 s timeout when the first one holds the write lock.
      other.rawAll('PRAGMA busy_timeout = 0')

      // Run a whole competing save at the point where the first one has stored
      // its text but not yet its topics.
      const writeTopics = db.saveMemoryTopics.bind(db)
      let competing: ReturnType<typeof save> | undefined
      vi.spyOn(db, 'saveMemoryTopics').mockImplementation((...args) => {
        competing ??= save('typescript', 'k', {}, other)
        writeTopics(...args)
      })

      expect(save('sqlite checkpoint', 'k').isError).toBeUndefined()

      expect(competing).toBeDefined()
      expect(contents()).toHaveLength(1)
      expect(topics()).toEqual(extractTopicsFromContent(contents()[0]).sort())

      // The first save is over, so the other one now gets through as a whole.
      expect(save('typescript', 'k', {}, other).isError).toBeUndefined()
      expect(contents()).toEqual(['typescript'])
      expect(topics()).toEqual(['typescript'])
      expect(mapped()).toEqual([['typescript', 1]])
    } finally {
      other.close()
    }
  })

  it.each([
    ['has topics of its own', 'typescript'],
    ['has no topics', 'a b c'],
  ])('leaves a hand-written memory\'s topics alone when the refused extraction %s', (_, refused) => {
    save('sqlite checkpoint', 'k')

    expect(save(refused, 'k', { origin: 'agent-inferred' }).isError).toBeUndefined()

    expect(contents()).toEqual(['sqlite checkpoint'])
    expect(topics()).toEqual(['checkpoint', 'sqlite'])
    expect(mapped()).toEqual([['checkpoint', 1], ['sqlite', 1]])
  })

  it('files topics under no project when the session is unknown', () => {
    expect(save('sqlite checkpoint', 'k', { sessionId: 'not-indexed' }).isError).toBeUndefined()

    expect(db.rawAll('SELECT project_id FROM memories')).toEqual([{ project_id: null }])
    expect(db.rawAll('SELECT topic_key, project_id FROM memory_topics ORDER BY topic_key')).toEqual([
      { topic_key: 'checkpoint', project_id: '' },
      { topic_key: 'sqlite', project_id: '' },
    ])
    expect(mapped()).toEqual([])
  })
})

describe('recall_save when the topics cannot be written', () => {
  // ABORT undoes the failing statement. ROLLBACK ends the whole transaction, as
  // SQLite itself may do on a full disk or an I/O error.
  it.each(['ABORT', 'ROLLBACK'])('still saves the memory and keeps the old topics (%s)', (action) => {
    save('sqlite checkpoint', 'k')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    db.rawExec(`
      CREATE TRIGGER fail_topics BEFORE INSERT ON memory_topics
      BEGIN SELECT RAISE(${action}, 'topics unavailable'); END;
    `)

    const overwrite = save('typescript', 'k')
    const fresh = save('typescript again', undefined)

    expect(overwrite.isError).toBeUndefined()
    expect(fresh.isError).toBeUndefined()
    expect(contents()).toEqual(['typescript', 'typescript again'])
    expect(topics()).toEqual(['checkpoint', 'sqlite'])
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0].join(' ')).toContain('topics unavailable')
  })

  it('keeps the new topics when only the knowledge_map rebuild fails', () => {
    save('sqlite checkpoint', 'k')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    db.rawExec(`
      CREATE TRIGGER fail_map BEFORE INSERT ON knowledge_map
      BEGIN SELECT RAISE(ABORT, 'map unavailable'); END;
    `)

    expect(save('typescript', 'k').isError).toBeUndefined()

    expect(contents()).toEqual(['typescript'])
    expect(topics()).toEqual(['typescript'])
    expect(warn.mock.calls[0].join(' ')).toContain('map unavailable')
  })
})
