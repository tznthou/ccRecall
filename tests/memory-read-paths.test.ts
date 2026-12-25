// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { Database } from '../src/core/database'

// Every read path below shares one project-scope condition and one column list.
// Each path is checked on its own: a wrong scope in one of them leaks another
// project's memories, and the other paths would still look right.

let tmpDir: string
let db: Database

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrecall-read-paths-'))
  db = new Database(path.join(tmpDir, 'test.db'))
  db.upsertProject('proj-A', 'A')
  db.upsertProject('proj-B', 'B')
  db.rawExec(`
    INSERT INTO sessions (id, project_id, file_path, started_at, ended_at)
    VALUES ('sess-A', 'proj-A', '/tmp/a.jsonl', '2026-04-17T00:00:00Z', '2026-04-17T00:10:00Z'),
           ('sess-B', 'proj-B', '/tmp/b.jsonl', '2026-04-17T00:00:00Z', '2026-04-17T00:10:00Z')
  `)
})

afterEach(async () => {
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

/** One memory of every ownership kind. The last one claims proj-A in its own
 *  project_id while its session row is missing, so only the session side of the
 *  scope condition decides whether it is visible. */
function seedEveryOwner(): void {
  const save = (content: string, sessionId: string | null, projectId?: string) =>
    db.saveMemory({ sessionId, messageId: null, type: 'decision', content, projectId })
  save('UI sessA', 'sess-A')
  save('UI sessB', 'sess-B')
  save('UI manualA', null, 'proj-A')
  save('UI manualB', null, 'proj-B')
  save('UI global', null)
  const orphan = save('UI orphanA', 'missing-session')
  db.rawExec(`UPDATE memories SET project_id = 'proj-A' WHERE id = ${orphan}`)
}

const contents = (rows: Array<{ content: string }>) => rows.map(r => r.content).sort()

const IN_A = ['UI global', 'UI manualA', 'UI sessA']
const IN_B = ['UI global', 'UI manualB', 'UI sessB']
const IN_UNKNOWN = ['UI global']

describe('project scope of each read path', () => {
  beforeEach(seedEveryOwner)

  const paths: Array<[string, (projectId: string) => Array<{ content: string }>]> = [
    // Three characters or more goes through FTS, two goes through LIKE.
    ['FTS search', p => db.queryMemories('sessA sessB manualA manualB global orphanA', 20, p)],
    ['LIKE fallback', p => db.queryMemories('UI', 20, p)],
    ['startup, never-used memories', p => db.getStartupMemories(p, 20)],
    ['startup, already-used memories', (p) => {
      db.rawExec("UPDATE memories SET access_count = 1, last_accessed = datetime('now')")
      return db.getStartupMemories(p, 20)
    }],
  ]

  it.each(paths)('%s returns own and global memories only', (_name, read) => {
    expect(contents(read('proj-A'))).toEqual(IN_A)
    expect(contents(read('proj-B'))).toEqual(IN_B)
    expect(contents(read('proj-unknown'))).toEqual(IN_UNKNOWN)
  })

  it('returns every project from the LIKE fallback when no project is given', () => {
    const all = [...new Set([...IN_A, ...IN_B, 'UI orphanA'])].sort()
    for (const none of [undefined, null, '']) {
      expect(contents(db.queryMemories('UI', 20, none))).toEqual(all)
    }
  })

  it('fills startup slots with never-used memories before used ones', () => {
    // At limit 1 the later tier never runs, so this row can only come from the
    // never-used tier even though the used ones rank higher on confidence.
    db.rawExec(`UPDATE memories SET access_count = 1, last_accessed = datetime('now'), confidence = 1.0
                WHERE content != 'UI manualA'`)
    expect(contents(db.getStartupMemories('proj-A', 1))).toEqual(['UI manualA'])
  })
})

describe('fields returned by each read path', () => {
  it('maps every column to the same memory', () => {
    const id = db.saveMemory({
      sessionId: 'sess-A', messageId: 'msg-1', type: 'pattern',
      content: 'UI columns', confidence: 0.9, key: 'the-key',
    })
    db.rawExec(`UPDATE memories SET created_at = '2026-05-01 02:03:04' WHERE id = ${id}`)
    db.saveMemoryTopics(id, 'proj-A', ['shared-topic'])
    db.rebuildKnowledgeMap('proj-A')
    db.saveSessionTopics('sess-B', 'proj-B', ['shared-topic'])
    db.rebuildKnowledgeMap('proj-B')

    const expected = {
      id, sessionId: 'sess-A', messageId: 'msg-1', type: 'pattern',
      content: 'UI columns', confidence: 0.9, key: 'the-key', createdAt: '2026-05-01 02:03:04',
    }

    expect(db.queryMemories('columns', 5)).toEqual([expected])
    expect(db.queryMemories('columns', 5, 'proj-A')).toEqual([expected])
    expect(db.queryMemories('UI', 5)).toEqual([expected])
    expect(db.queryMemories('UI', 5, 'proj-A')).toEqual([expected])
    expect(db.getMemoriesByTopics('proj-A', ['shared-topic'], 5)).toEqual([expected])
    expect(db.getMemoriesByTopicRelevance('proj-A', ['shared-topic'], 5)).toEqual([expected])
    expect(db.getMemoriesByKey('the-key', 'proj-A', 5))
      .toEqual([{ ...expected, projectId: 'proj-A', compressed: false }])
    // Cross-project tier, then never-used, then already-used.
    expect(db.getStartupMemories('proj-B', 5)).toEqual([expected])
    expect(db.getStartupMemories('proj-A', 5)).toEqual([expected])
    db.touchMemory([id])
    expect(db.getStartupMemories('proj-A', 5)).toEqual([expected])
  })
})

describe('project recorded on memory topics', () => {
  const writers: Array<[string, () => void]> = [
    ['backfillMemoryTopics', () => { db.backfillMemoryTopics(() => ['t']) }],
    ['rebuildMemoryTopics', () => { db.rebuildMemoryTopics(() => ['t']) }],
  ]

  it.each(writers)('%s takes the session, then the memory, then empty', (_name, write) => {
    const save = (content: string, sessionId: string | null, storedProject: string | null) => {
      const id = db.saveMemory({ sessionId, messageId: null, type: 'decision', content })
      db.rawExec(`UPDATE memories SET project_id = ${storedProject ? `'${storedProject}'` : 'NULL'} WHERE id = ${id}`)
    }
    save('session wins over stored', 'sess-A', 'proj-B')
    save('missing session, stored', 'missing-session', 'proj-B')
    save('missing session, nothing stored', 'missing-session', null)
    save('manual, stored', null, 'proj-B')
    save('manual, nothing stored', null, null)

    write()

    expect(db.rawAll(`
      SELECT m.content, mt.project_id FROM memory_topics mt
      JOIN memories m ON m.id = mt.memory_id ORDER BY m.id
    `)).toEqual([
      { content: 'session wins over stored', project_id: 'proj-A' },
      { content: 'missing session, stored', project_id: 'proj-B' },
      { content: 'missing session, nothing stored', project_id: '' },
      { content: 'manual, stored', project_id: 'proj-B' },
      { content: 'manual, nothing stored', project_id: '' },
    ])
  })
})
