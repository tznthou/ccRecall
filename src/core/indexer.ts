// SPDX-License-Identifier: Apache-2.0
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { IndexerStatus, ParsedLine, ParsedSession } from './types.js'
import { Database } from './database.js'
import { scanProjects, scanSubagents } from './scanner.js'
import { parseSession } from './parser.js'
import { summarizeSession } from './summarizer.js'
import { extractFromSession } from './topic-extractor.js'

export type ProgressCallback = (status: IndexerStatus) => void

/** Milliseconds spent per runIndexer step, accumulated across sessions; plus counts. */
export type IndexerTimings = Record<string, number>

/** Which projects get their knowledge_map rebuilt at the end of a round:
 *  'all' = every project on disk, which also repairs what other processes
 *  changed; 'changed' = only those this process has changed since their last
 *  rebuild. */
export type RebuildScope = 'all' | 'changed'

/**
 * 同一 requestId 的 assistant entries 只保留最後一個的 token 值，其他清零為 null。
 * 修正 Claude Code JSONL 將單次 API response 拆成多個 entries 造成的 token 重複計算。
 */
export function deduplicateTokensByRequestId(lines: ParsedLine[]): ParsedLine[] {
  // 收集同一 requestId 的最後一個 assistant entry index
  const lastIndex = new Map<string, number>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.role === 'assistant' && line.requestId) {
      lastIndex.set(line.requestId, i)
    }
  }

  return lines.map((line, i) => {
    if (line.role === 'assistant' && line.requestId && lastIndex.get(line.requestId) !== i) {
      return { ...line, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null }
    }
    return line
  })
}

/**
 * 執行首次/增量索引。
 * 掃描 baseDir 下所有 JSONL，比對 file_mtime 決定哪些需要（重新）索引，
 * 解析後寫入 DB。
 *
 * `rebuild` defaults to 'all': 'changed' is only complete in a long-lived
 * process that also runs 'all' from time to time, which one-shot callers
 * (CLI, scripts) do not.
 *
 * Rounds may overlap (watcher and rescue). Every write and every rebuild is one
 * synchronous transaction, so another round only gets in between them. A round
 * that indexes a session records the project as stale in the same step and
 * rebuilds after its own writes, so no change is left without a later rebuild.
 */
export async function runIndexer(
  db: Database,
  onProgress?: ProgressCallback,
  baseDir?: string,
  timings?: IndexerTimings,
  opts: { rebuild?: RebuildScope } = {},
): Promise<void> {
  let t0 = 0
  const start = (): void => { if (timings) t0 = performance.now() }
  const lap = (key: string): void => {
    if (timings) timings[key] = (timings[key] ?? 0) + performance.now() - t0
  }
  const count = (key: string, n = 1): void => {
    if (timings) timings[key] = (timings[key] ?? 0) + n
  }

  // 1. SCANNING
  onProgress?.({ phase: 'scanning', progress: 0, total: 0, current: 0 })
  start()
  const projects = await scanProjects(baseDir)
  lap('1_scan')

  // 確保所有 project 都寫入 DB（含空 project）
  start()
  for (const project of projects) {
    db.upsertProject(project.projectId, project.displayName)
  }
  lap('1_upsertProjects')

  // 2. DIFFING — 批次取得所有已索引 mtime，避免 N+1 query
  interface SessionToIndex {
    filePath: string
    fileSize: number
    fileMtime: string
    sessionId: string
    projectId: string
    projectDisplayName: string
  }

  start()
  const existingMtimes = db.getAllSessionMtimes()
  const sessionsToIndex: SessionToIndex[] = []
  const scannedSessionIds = new Set<string>()

  for (const project of projects) {
    for (const session of project.sessions) {
      scannedSessionIds.add(session.sessionId)
      const existing = existingMtimes.get(session.sessionId)
      // 重新索引條件：新 session、mtime 變更、或 archived session 重新出現
      if (!existing || existing.mtime !== session.fileMtime || existing.archived) {
        sessionsToIndex.push({
          ...session,
          projectId: project.projectId,
          projectDisplayName: project.displayName,
        })
      }
    }
  }

  // 標記 DB 中存在但掃描不到的 session 為 archived
  db.archiveStaleSessionsExcept(scannedSessionIds)
  lap('2_diff')
  count('n_sessionsScanned', scannedSessionIds.size)
  count('n_sessionsToIndex', sessionsToIndex.length)

  // 3. INDEXING — 按 fileMtime 升冪排序，確保舊 session 先索引（UUID 去重依賴此順序）
  sessionsToIndex.sort((a, b) => a.fileMtime.localeCompare(b.fileMtime))
  const total = sessionsToIndex.length

  for (let i = 0; i < total; i++) {
    onProgress?.({
      phase: 'indexing',
      progress: Math.round((i / total) * 100),
      total,
      current: i,
    })

    const s = sessionsToIndex[i]

    // 解析 JSONL — 讀取失敗跳過，不中斷
    let parsed: ParsedSession
    start()
    try {
      parsed = await parseSession(s.filePath, s.sessionId)
    } catch {
      continue
    }
    lap('3a_parse')
    count('n_bytesParsed', s.fileSize)
    count('n_linesParsed', parsed.messages.length)

    start()
    // requestId token 去重：同一 API response 的多個 entries 只保留最後一個的 token
    const dedupedLines = deduplicateTokensByRequestId(parsed.messages)

    // UUID 去重：過濾掉其他 session 已索引的 replay entries（排除自身，避免 re-index 時自己匹配自己）
    const uuids = dedupedLines.filter(m => m.uuid).map(m => m.uuid!)
    const existingUuids = uuids.length > 0 ? db.getExistingUuids(uuids, s.sessionId) : new Set<string>()
    const messages = dedupedLines.filter(m => !(m.uuid && existingUuids.has(m.uuid)))

    // 純 replay session（所有 messages 都被去重）→ 跳過，不寫入 DB
    if (messages.length === 0 && parsed.messages.length > 0) { lap('3b_dedupe'); continue }

    // 去重後的時間範圍
    let startedAt = parsed.startedAt
    let endedAt = parsed.endedAt
    if (existingUuids.size > 0 && messages.length > 0) {
      const timestamps = messages.filter(m => m.timestamp).map(m => m.timestamp!)
      if (timestamps.length > 0) {
        startedAt = timestamps.reduce((a, b) => a < b ? a : b)
        endedAt = timestamps.reduce((a, b) => a > b ? a : b)
      }
    }

    lap('3b_dedupe')

    // 用去重後的 messages 產生 session 摘要 + session_files
    start()
    const { summary, sessionFiles } = summarizeSession(messages, startedAt, endedAt)

    // DB 寫入 + topic 抽取在同一 transaction，避免 session row 已更新但 session_topics 未寫
    // 導致 file_mtime 匹配下次 indexer 會跳過此 session（sticky 空 topic 狀態）
    const topics = extractFromSession({ tags: summary.tags, filesTouched: summary.filesTouched })
    lap('3c_summarize')
    start()
    db.runTransaction(() => {
      db.indexSession({
        sessionId: s.sessionId,
        projectId: s.projectId,
        projectDisplayName: s.projectDisplayName,
        title: parsed.title,
        messageCount: messages.length,
        filePath: s.filePath,
        fileSize: s.fileSize,
        fileMtime: s.fileMtime,
        startedAt,
        endedAt,
        summaryText: summary.summaryText,
        intentText: summary.intentText || null,
        outcomeStatus: summary.outcomeStatus,
        outcomeSignals: JSON.stringify(summary.outcomeSignals),
        durationSeconds: summary.durationSeconds,
        activeDurationSeconds: summary.activeDurationSeconds,
        summaryVersion: summary.summaryVersion,
        tags: summary.tags,
        filesTouched: summary.filesTouched,
        toolsUsed: summary.toolsUsed,
        sessionFiles,
        messages,
      })
      db.saveSessionTopics(s.sessionId, s.projectId, topics)
    })
    lap('3d_dbWrite')
  }

  // 4. SUBAGENT SCANNING — 對有變動的 session，掃描 subagents/
  start()
  const existingSubMtimes = db.getAllSubagentMtimes()
  for (const project of projects) {
    for (const session of project.sessions) {
      // session 目錄：<project>/<sessionId>/
      const sessionDir = path.join(path.dirname(session.filePath), session.sessionId)
      let subagents
      try {
        subagents = await scanSubagents(sessionDir, session.sessionId)
      } catch {
        continue
      }
      if (subagents.length === 0) continue

      // 清理磁碟已刪除的 stale subagents
      const scannedSubIds = new Set(subagents.map(s => s.subagentId))
      const storedSubIds = db.getSubagentSessionIds(session.sessionId)
      for (const storedId of storedSubIds) {
        if (!scannedSubIds.has(storedId)) {
          db.deleteSubagentSession(storedId)
        }
      }

      for (const sub of subagents) {
        // 增量比對：mtime 沒變就跳過
        const existingMtime = existingSubMtimes.get(sub.subagentId)
        if (existingMtime && existingMtime === sub.fileMtime) continue
        count('n_subagentsToIndex')

        // 解析 subagent JSONL
        let parsed: ParsedSession
        try {
          parsed = await parseSession(sub.filePath, sub.subagentId)
        } catch {
          continue
        }

        // 在單一 transaction 中寫入 metadata + content，避免不一致
        db.runTransaction(() => {
          db.indexSubagentSession({
            id: sub.subagentId,
            parentSessionId: sub.parentSessionId,
            agentType: sub.agentType,
            filePath: sub.filePath,
            fileSize: sub.fileSize,
            fileMtime: sub.fileMtime,
            messageCount: parsed.messages.length,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
          })

          db.indexSession({
            sessionId: sub.subagentId,
            projectId: project.projectId,
            projectDisplayName: project.displayName,
            title: parsed.title,
            messageCount: parsed.messages.length,
            filePath: sub.filePath,
            fileSize: sub.fileSize,
            fileMtime: sub.fileMtime,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
            messages: deduplicateTokensByRequestId(parsed.messages),
          })
        })
      }
    }
  }

  lap('4_subagents')

  // 5. FINALIZE — 更新所有 project 統計（stale cleanup 可能影響任何 project）
  for (const project of projects) {
    start()
    db.updateProjectStats(project.projectId)
    lap('5a_projectStats')
  }
  count('n_projects', projects.length)

  // Stale projects are included in 'all' because one may have left the disk.
  const toRebuild = new Set(db.getStaleKnowledgeMaps())
  if (opts.rebuild !== 'changed') {
    for (const project of projects) toRebuild.add(project.projectId)
  }
  for (const projectId of toRebuild) {
    // SQLite calls block the process: let waiting HTTP requests in between two
    // projects, or the hooks time out and start without any memories.
    await nextTurn()
    start()
    db.rebuildKnowledgeMap(projectId)
    lap('5b_knowledgeMap')
  }
  count('n_mapsRebuilt', toRebuild.size)

  // 6. CHECKPOINT — batch end is the safe stall point (writes are synchronous,
  // so an overlapping round has none open; HTTP reads are ms-scale). Without
  // this, WAL drifts up to ~624 MB after 8h uptime (issue #11). busy=1 means a
  // reader held a snapshot past busy_timeout — TRUNCATE is a no-op and the next
  // batch retries.
  start()
  const cp = db.checkpointTruncate()
  lap('6_checkpoint')
  if (cp.busy !== 0) {
    console.warn('[indexer] WAL checkpoint busy — readers held snapshot; deferred to next batch')
  }

  onProgress?.({ phase: 'done', progress: 100, total, current: total })
}
