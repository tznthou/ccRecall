// SPDX-License-Identifier: Apache-2.0
import BetterSqlite3 from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync } from 'node:fs'
import { ensureCcrecallDir, secureCcrecallFile } from './secure-dir.js'
import path from 'node:path'
import type { Project, SessionMeta, SearchOptions, SessionSearchPage, SessionFile, FileOperation, OutcomeStatus, FileHistoryEntry, SubagentSession, SessionFileInput, Memory, MemoryType, Topic, InjectionSource } from './types.js'
import { COMPRESSION_THRESHOLDS as GATE } from './compression-thresholds.js'
import { scrubErrorMessage } from './log-safe.js'

/** 64-bit signed hash for message_uuids (v24 dual-hash schema). First 8 bytes
 *  of SHA-256 read as a signed BigInt — exactly the SQLite INTEGER range, so
 *  uuid_hash doubles as the rowid (zero autoindex). Collision odds at ~400k
 *  rows ≈ 4e-9; a collision merely makes one replayed message skip indexing.
 *
 *  ⚠️ Reading these values back REQUIRES `.safeIntegers(true)` on the statement:
 *  better-sqlite3 otherwise returns a lossy JS number for |v| > 2^53 and any
 *  Map<bigint, …> reverse lookup silently misses (dedup would silently die). */
export function hash64(s: string): bigint {
  return createHash('sha256').update(s).digest().readBigInt64BE(0)
}

/** Q1 (2026-09-11): clean up a model-supplied message citation.
 *
 *  The extraction transcript prints `--- human [<uuid>] ---`, and a model
 *  copying that value sometimes brings the brackets along. Stripping those is
 *  the whole of the normalisation. Anything cleverer — case folding, pulling a
 *  uuid-shaped substring out of a longer string — would hard-code an
 *  assumption about an id format Claude Code is free to change, and being
 *  wrong there costs a silently dropped citation rather than a visible error. */
export function normaliseMessageUuid(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^\[+/, '').replace(/\]+$/, '').trim()
  return trimmed === '' ? null : trimmed
}

/** 寫入 memories 時使用的參數型別 */
export interface MemoryInput {
  sessionId: string | null
  messageId: string | null
  content: string
  type: MemoryType
  confidence?: number
  /** Phase 4b: denormalized project scope. Session-backed memories auto-derive
   *  this from sessions.project_id if omitted. Manual memories should set this
   *  to avoid cross-project leakage. */
  projectId?: string | null
  /** v0.4.1: stable slug for key-based upsert dedup. When provided, a second
   *  save with the same (project_id, key) updates instead of inserting. */
  key?: string | null
  /** v0.7.3: who wrote this. Defaults to 'explicit' — the fail-safe direction,
   *  because the guard in writeMemory refuses to let 'agent-inferred' overwrite
   *  'explicit'. An extraction that forgets the parameter therefore over-protects
   *  its own row rather than destroying a hand-written one. */
  origin?: MemoryOrigin
}

/** Who wrote a memory. Automatic extraction and hand-written saves share the
 *  same `recall_save` entry point, so this is stated by the caller rather than
 *  inferred from the request. */
export type MemoryOrigin = 'explicit' | 'agent-inferred'

/** 寫入 messages 時使用的參數型別 */
export interface MessageInput {
  type: string
  uuid: string | null
  role: string | null
  contentText: string | null
  contentJson: string | null
  hasToolUse: boolean
  hasToolResult: boolean
  toolNames: string[]
  timestamp: string | null
  sequence: number
  rawJson: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheCreationTokens: number | null
  model: string | null
}

/** indexSession 的參數型別 */
export interface IndexSessionParams {
  sessionId: string
  projectId: string
  projectDisplayName: string
  title: string | null
  messageCount: number
  filePath: string
  fileSize: number
  fileMtime: string
  startedAt: string | null
  endedAt: string | null
  summaryText?: string | null
  intentText?: string | null
  outcomeStatus?: OutcomeStatus
  outcomeSignals?: string | null
  durationSeconds?: number | null
  activeDurationSeconds?: number | null
  summaryVersion?: number | null
  tags?: string | null
  filesTouched?: string | null
  toolsUsed?: string | null
  sessionFiles?: SessionFileInput[]
  messages: MessageInput[]
}

/** sessions 資料表的完整欄位 SELECT 子句（getSessions / getSessionById 共用） */
const SESSION_SELECT_COLUMNS = `id, project_id, title, message_count, started_at, ended_at, archived,
       summary_text, intent_text, outcome_status, duration_seconds, active_duration_seconds, summary_version,
       tags, files_touched, tools_used, total_input_tokens, total_output_tokens`

interface SessionRow {
  id: string
  project_id: string
  title: string | null
  message_count: number
  started_at: string | null
  ended_at: string | null
  archived: number
  summary_text: string | null
  intent_text: string | null
  outcome_status: string | null
  duration_seconds: number | null
  active_duration_seconds: number | null
  summary_version: number | null
  tags: string | null
  files_touched: string | null
  tools_used: string | null
  total_input_tokens: number | null
  total_output_tokens: number | null
}

function mapSessionRow(r: SessionRow): SessionMeta {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    messageCount: r.message_count,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    archived: r.archived === 1,
    summaryText: r.summary_text,
    intentText: r.intent_text,
    outcomeStatus: (r.outcome_status as OutcomeStatus) ?? null,
    durationSeconds: r.duration_seconds,
    activeDurationSeconds: r.active_duration_seconds,
    summaryVersion: r.summary_version,
    tags: r.tags,
    filesTouched: r.files_touched,
    toolsUsed: r.tools_used,
    totalInputTokens: r.total_input_tokens,
    totalOutputTokens: r.total_output_tokens,
  }
}

interface MemoryRow {
  id: number
  session_id: string | null
  message_id: string | null
  content: string
  type: string
  confidence: number
  key: string | null
  created_at: string
}

/** Phase 4d compression candidate row — LEFT JOIN sessions for summary/intent. */
interface CompressionCandidateRow {
  id: number
  session_id: string | null
  content: string
  compression_level: number
  access_count: number
  age_days: number
  effective_confidence: number | null
  session_exists: number
}

/** Phase 4d: normalised shape consumed by the compression pipeline. */
export interface CompressionCandidate {
  id: number
  sessionId: string | null
  content: string
  compressionLevel: number
  accessCount: number
  ageDays: number
  effectiveConfidence: number
  /** True when the session row that `sessionId` points at still exists.
   *  False for manual memories (sessionId is null) or orphaned rows. Used by
   *  the compression pipeline to block irreversible auto-delete of orphans. */
  sessionExists: boolean
}

/** What a caller read from a row, to make a later write conditional on it.
 *  The session counts too: whether a memory may be deleted depends on its
 *  session, so a decision made under one session must not apply under another. */
export type MemorySnapshot = Pick<CompressionCandidate, 'content' | 'compressionLevel' | 'sessionId'>

/** `IS`, not `=`: a manual memory has no session, and NULL = NULL is not true. */
const STILL_AS_READ = 'AND content = ? AND compression_level = ? AND session_id IS ?'
const snapshotParams = (s: MemorySnapshot) => [s.content, s.compressionLevel, s.sessionId]

/** A memory found by key, with what the reader needs to judge it. */
export type KeyedMemory = Memory & { projectId: string | null; compressed: boolean }

function mapMemoryRow(r: MemoryRow): Memory {
  return {
    id: r.id,
    sessionId: r.session_id,
    messageId: r.message_id,
    content: r.content,
    type: r.type as MemoryType,
    confidence: r.confidence,
    key: r.key,
    createdAt: r.created_at,
  }
}

interface TopicRow {
  topic_key: string
  project_id: string
  mention_count: number
  last_touched: string
}

function mapTopicRow(r: TopicRow): Topic {
  return {
    topicKey: r.topic_key,
    projectId: r.project_id,
    mentionCount: r.mention_count,
    lastTouched: r.last_touched,
  }
}

/** Migration 定義 */
interface Migration {
  version: number
  description: string
  up: (db: BetterSqlite3.Database) => void
}

/** 重建 message_content / message_archive 表，修正 FK 指向 messages */
function rebuildSideTables(db: BetterSqlite3.Database): void {
  db.exec(`
    ALTER TABLE message_content RENAME TO message_content_old;
    CREATE TABLE message_content (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      content_json TEXT
    );
    INSERT INTO message_content SELECT * FROM message_content_old;
    DROP TABLE message_content_old;

    ALTER TABLE message_archive RENAME TO message_archive_old;
    CREATE TABLE message_archive (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      raw_json TEXT
    );
    INSERT INTO message_archive SELECT * FROM message_archive_old;
    DROP TABLE message_archive_old;
  `)
}

/** 所有 migrations，依 version 遞增排列 */
const migrations: Migration[] = [
  {
    version: 1,
    description: 'split messages: content_json → message_content, raw_json → message_archive',
    up: (db) => {
      // 檢查是否為舊 schema（messages 表有 content_json 欄位）
      // 新建的 DB 已在 initSchema 用 slim schema，不需搬移
      const cols = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>
      const hasContentJson = cols.some(c => c.name === 'content_json')
      if (!hasContentJson) return // 新 DB，不需 migration

      // 1. 建立新表（IF NOT EXISTS 因為 initSchema 可能已建過空表）
      db.exec(`
        CREATE TABLE IF NOT EXISTS message_content (
          message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          content_json TEXT
        );

        CREATE TABLE IF NOT EXISTS message_archive (
          message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          raw_json TEXT
        );
      `)

      // 2. 批量搬移資料（OR IGNORE 防止 initSchema 先建表後殘留資料導致 UNIQUE 衝突）
      db.exec(`
        INSERT OR IGNORE INTO message_content (message_id, content_json)
          SELECT id, content_json FROM messages WHERE content_json IS NOT NULL;

        INSERT OR IGNORE INTO message_archive (message_id, raw_json)
          SELECT id, raw_json FROM messages WHERE raw_json IS NOT NULL;
      `)

      // 3. Rename + recreate slim messages table
      // 注意：ALTER TABLE RENAME 會自動更新所有 FK references 指向新名稱
      // 所以 message_content/message_archive 的 FK 會被改成指向 messages_old
      // 必須在 DROP messages_old 後重建這兩張表
      db.exec(`
        ALTER TABLE messages RENAME TO messages_old;

        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          type TEXT NOT NULL,
          role TEXT,
          content_text TEXT,
          has_tool_use INTEGER DEFAULT 0,
          has_tool_result INTEGER DEFAULT 0,
          tool_names TEXT,
          timestamp TEXT,
          sequence INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        INSERT INTO messages (id, session_id, type, role, content_text, has_tool_use, has_tool_result, tool_names, timestamp, sequence, created_at)
          SELECT id, session_id, type, role, content_text, has_tool_use, has_tool_result, tool_names, timestamp, sequence, created_at
          FROM messages_old;

        DROP TABLE messages_old;

        CREATE INDEX idx_messages_session ON messages(session_id, sequence);
      `)

      // 4. 重建 message_content / message_archive（FK 被 RENAME 改壞了）
      rebuildSideTables(db)

      // 5. 重建 FTS5 triggers（舊 trigger 隨 messages_old 一起消失了）
      db.exec(`
        DROP TRIGGER IF EXISTS messages_ai;
        DROP TRIGGER IF EXISTS messages_ad;

        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, content_text) VALUES (new.id, new.content_text);
        END;

        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content_text) VALUES ('delete', old.id, old.content_text);
        END;
      `)
    },
  },
  {
    version: 2,
    description: 'add archived column to sessions',
    up: (db) => {
      const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'archived')) return // 新 DB 已有
      db.exec('ALTER TABLE sessions ADD COLUMN archived INTEGER DEFAULT 0')
    },
  },
  // v3 被開發期間的臨時 migration 佔用（已 apply 到生產 DB），故跳至 v4
  {
    version: 4,
    description: 'fix FK references broken by v1 rename (message_content/archive → messages)',
    up: (db) => {
      // v1 的 ALTER TABLE messages RENAME TO messages_old 會讓
      // message_content/archive 的 FK 自動被 SQLite 改成指向 messages_old
      const schema = (db.prepare("SELECT sql FROM sqlite_master WHERE name='message_content'").get() as { sql: string })?.sql ?? ''
      if (!schema.includes('messages_old')) return // FK 已正確

      rebuildSideTables(db)
    },
  },
  {
    version: 5,
    description: 'add session summary columns (summary_text, tags, files_touched, tools_used)',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'summary_text')) return
      db.exec(`
        ALTER TABLE sessions ADD COLUMN summary_text TEXT;
        ALTER TABLE sessions ADD COLUMN tags TEXT;
        ALTER TABLE sessions ADD COLUMN files_touched TEXT;
        ALTER TABLE sessions ADD COLUMN tools_used TEXT;
      `)
      // 清空 file_mtime 強制所有既有 session 在下次 indexer run 時 re-index
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 6,
    description: 'add sessions_fts for session-level search (title, tags, files_touched, summary_text)',
    up: (db) => {
      const exists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sessions_fts'",
      ).get()
      if (exists) return
      db.exec(`
        CREATE VIRTUAL TABLE sessions_fts USING fts5(
          title,
          tags,
          files_touched,
          summary_text,
          content='sessions',
          content_rowid='rowid',
          tokenize='unicode61'
        );
      `)
      // 回填既有 session 資料
      db.exec(`
        INSERT INTO sessions_fts(rowid, title, tags, files_touched, summary_text)
        SELECT rowid, COALESCE(title,''), COALESCE(tags,''), COALESCE(files_touched,''), COALESCE(summary_text,'')
        FROM sessions;
      `)
    },
  },
  {
    version: 7,
    description: 'add token usage columns to messages and sessions (Phase 2.5 Context Budget)',
    up: (db) => {
      const msgCols = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
      if (msgCols.some(c => c.name === 'input_tokens')) return
      db.exec(`
        ALTER TABLE messages ADD COLUMN input_tokens INTEGER;
        ALTER TABLE messages ADD COLUMN output_tokens INTEGER;
        ALTER TABLE messages ADD COLUMN cache_read_tokens INTEGER;
        ALTER TABLE messages ADD COLUMN cache_creation_tokens INTEGER;
        ALTER TABLE messages ADD COLUMN model TEXT;
        ALTER TABLE sessions ADD COLUMN total_input_tokens INTEGER;
        ALTER TABLE sessions ADD COLUMN total_output_tokens INTEGER;
      `)
      // 清空 file_mtime 強制 re-index，讓既有 session 填入 token 資料
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 8,
    description: 'Phase 3: structured summary + session_files reverse index',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      if (!cols.some(c => c.name === 'intent_text')) {
        db.exec(`
          ALTER TABLE sessions ADD COLUMN intent_text TEXT;
          ALTER TABLE sessions ADD COLUMN outcome_status TEXT;
          ALTER TABLE sessions ADD COLUMN outcome_signals TEXT;
          ALTER TABLE sessions ADD COLUMN duration_seconds INTEGER;
          ALTER TABLE sessions ADD COLUMN summary_version INTEGER;
        `)
      }
      // session_files 反向索引表
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_files (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          file_path TEXT NOT NULL,
          operation TEXT NOT NULL,
          count INTEGER DEFAULT 1,
          first_seen_seq INTEGER,
          last_seen_seq INTEGER,
          PRIMARY KEY (session_id, file_path, operation)
        );
        CREATE INDEX IF NOT EXISTS idx_session_files_path ON session_files(file_path);
        CREATE INDEX IF NOT EXISTS idx_session_files_session ON session_files(session_id);
      `)
      // 清空 file_mtime 強制全量 re-index
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 9,
    description: 'rebuild sessions_fts with intent_text column for search enhancement',
    up: (db) => {
      db.exec(`
        DROP TABLE IF EXISTS sessions_fts;
        CREATE VIRTUAL TABLE sessions_fts USING fts5(
          title,
          tags,
          files_touched,
          summary_text,
          intent_text,
          content='sessions',
          content_rowid='rowid',
          tokenize='unicode61'
        );
        INSERT INTO sessions_fts(rowid, title, tags, files_touched, summary_text, intent_text)
        SELECT rowid, COALESCE(title,''), COALESCE(tags,''), COALESCE(files_touched,''),
               COALESCE(summary_text,''), COALESCE(intent_text,'')
        FROM sessions;
      `)
    },
  },
  {
    version: 10,
    description: 'add uuid column to messages for cross-session dedup (resumed sessions)',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'uuid')) return
      db.exec(`
        ALTER TABLE messages ADD COLUMN uuid TEXT;
        CREATE INDEX idx_messages_uuid ON messages(uuid);
      `)
      // 強制全量 re-index，讓既有 messages 填入 uuid
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 11,
    description: 'add active_duration_seconds column to sessions',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'active_duration_seconds')) return
      db.exec('ALTER TABLE sessions ADD COLUMN active_duration_seconds INTEGER')
      // 強制全量 re-index，讓既有 sessions 填入 active_duration_seconds
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 12,
    description: 'add subagent_sessions table for subagent file scanning',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS subagent_sessions (
          id TEXT PRIMARY KEY,
          parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          agent_type TEXT,
          file_path TEXT NOT NULL,
          file_size INTEGER,
          file_mtime TEXT,
          message_count INTEGER DEFAULT 0,
          started_at TEXT,
          ended_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_subagent_parent ON subagent_sessions(parent_session_id);
      `)
    },
  },
  {
    version: 13,
    description: 'force re-index to fix UUID self-dedup bug (v12 re-index dropped messages with uuid)',
    up: (db) => {
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 14,
    description: 'force re-index for requestId token dedup (fix ~2.3x inflated token counts)',
    up: (db) => {
      db.exec("UPDATE sessions SET file_mtime = NULL")
      db.exec("UPDATE subagent_sessions SET file_mtime = NULL")
    },
  },
  {
    version: 15,
    description: 'force re-index to strip system XML from contentText',
    up: (db) => {
      db.exec("UPDATE sessions SET file_mtime = NULL")
      db.exec("UPDATE subagent_sessions SET file_mtime = NULL")
    },
  },
  {
    version: 16,
    description: 'add memories table + memories_fts for Phase 2 memory layer',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          message_id TEXT,
          content TEXT NOT NULL,
          type TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0.8,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE VIRTUAL TABLE memories_fts USING fts5(
          content,
          content='memories',
          content_rowid='id',
          tokenize='unicode61'
        );

        CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
        END;

        CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.id, old.content);
        END;
      `)
    },
  },
  {
    version: 17,
    description: 'Phase 3a — knowledge_map + session_topics + memory_topics + session_checkpoints',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_map (
          topic_key     TEXT NOT NULL,
          project_id    TEXT NOT NULL REFERENCES projects(id),
          mention_count INTEGER DEFAULT 0,
          last_touched  TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (topic_key, project_id)
        );

        CREATE TABLE IF NOT EXISTS session_topics (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          topic_key  TEXT NOT NULL,
          project_id TEXT NOT NULL,
          PRIMARY KEY (session_id, topic_key)
        );

        CREATE TABLE IF NOT EXISTS memory_topics (
          memory_id  INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          topic_key  TEXT NOT NULL,
          project_id TEXT NOT NULL,
          PRIMARY KEY (memory_id, topic_key)
        );

        CREATE TABLE IF NOT EXISTS session_checkpoints (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          project_id    TEXT NOT NULL,
          snapshot_text TEXT NOT NULL,
          created_at    TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_knowledge_map_project ON knowledge_map(project_id, last_touched DESC);
        CREATE INDEX IF NOT EXISTS idx_session_topics_topic  ON session_topics(topic_key, project_id);
        CREATE INDEX IF NOT EXISTS idx_memory_topics_topic   ON memory_topics(topic_key, project_id);
        CREATE INDEX IF NOT EXISTS idx_checkpoints_session   ON session_checkpoints(session_id, created_at DESC);
      `)
      // 強制 reindex：existing sessions 需 re-run indexer 才會 populate session_topics + knowledge_map
      db.exec("UPDATE sessions SET file_mtime = NULL")
    },
  },
  {
    version: 18,
    description: 'Phase 4 — memories lifecycle: access tracking + compression metadata + project_id denormalize + FTS update trigger',
    up: (db) => {
      db.exec(`
        ALTER TABLE memories ADD COLUMN last_accessed TEXT;
        ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE memories ADD COLUMN compressed_at TEXT;
        ALTER TABLE memories ADD COLUMN compression_level INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE memories ADD COLUMN project_id TEXT;
      `)
      // Backfill session-backed memories' project_id from sessions table.
      // Manual memories (session_id IS NULL) remain NULL until Phase 4b wires the MCP param.
      db.exec(`
        UPDATE memories
        SET project_id = (
          SELECT project_id FROM sessions WHERE sessions.id = memories.session_id
        )
        WHERE session_id IS NOT NULL
      `)
      // AFTER UPDATE trigger: when memory.content is rewritten (e.g. compression),
      // keep memories_fts in sync. Existing _ai / _ad triggers only cover insert/delete.
      db.exec(`
        CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.id, old.content);
          INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
        END;
        CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id);
        CREATE INDEX IF NOT EXISTS idx_memories_access ON memories(last_accessed, access_count);
      `)
    },
  },
  {
    version: 19,
    description: 'switch FTS5 tokenizer to trigram for CJK support (3 tables)',
    up: (db) => {
      db.exec(`
        DROP TABLE IF EXISTS memories_fts;
        CREATE VIRTUAL TABLE memories_fts USING fts5(
          content,
          content='memories',
          content_rowid='id',
          tokenize='trigram'
        );
        INSERT INTO memories_fts(rowid, content)
        SELECT id, COALESCE(content, '') FROM memories;

        DROP TABLE IF EXISTS sessions_fts;
        CREATE VIRTUAL TABLE sessions_fts USING fts5(
          title,
          tags,
          files_touched,
          summary_text,
          intent_text,
          content='sessions',
          content_rowid='rowid',
          tokenize='trigram'
        );
        INSERT INTO sessions_fts(rowid, title, tags, files_touched, summary_text, intent_text)
        SELECT rowid, COALESCE(title,''), COALESCE(tags,''), COALESCE(files_touched,''),
               COALESCE(summary_text,''), COALESCE(intent_text,'')
        FROM sessions;

        DROP TABLE IF EXISTS messages_fts;
        CREATE VIRTUAL TABLE messages_fts USING fts5(
          content_text,
          content='messages',
          content_rowid='id',
          tokenize='trigram'
        );
        INSERT INTO messages_fts(rowid, content_text)
        SELECT id, COALESCE(content_text, '') FROM messages;
      `)
    },
  },
  {
    version: 20,
    description: 'drop messages/message_archive/message_content/messages_fts; introduce message_uuids lookup for UUID dedup',
    up: (db) => {
      // SQLite DDL is transactional — a throw here auto-rollbacks the migration
      // (unlike MySQL). runMigrations wraps each migration in db.transaction().
      db.exec(`
        CREATE TABLE IF NOT EXISTS message_uuids (
          uuid TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_message_uuids_session ON message_uuids(session_id);
      `)

      const messagesExists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='messages'",
      ).get()
      if (!messagesExists) return

      // Ordered backfill: older sessions first, then by sequence, so if two
      // sessions share a uuid (replay case) the earliest "owns" it via
      // INSERT OR IGNORE — matches production dedup semantics.
      db.exec(`
        INSERT OR IGNORE INTO message_uuids (uuid, session_id)
        SELECT m.uuid, m.session_id FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE m.uuid IS NOT NULL
        ORDER BY COALESCE(s.file_mtime, s.started_at, m.timestamp, m.created_at), m.sequence, m.id
      `)

      const oldCount = (db.prepare(
        "SELECT COUNT(DISTINCT uuid) AS c FROM messages WHERE uuid IS NOT NULL",
      ).get() as { c: number }).c
      const newCount = (db.prepare(
        "SELECT COUNT(*) AS c FROM message_uuids",
      ).get() as { c: number }).c
      if (oldCount !== newCount) {
        throw new Error(
          `v20 UUID backfill count mismatch (old=${oldCount}, new=${newCount}). ` +
          'This should not happen; please open a GitHub issue and attach ' +
          'your ~/.ccrecall/ccrecall.db.pre-v20.bak file.',
        )
      }

      db.exec(`
        DROP TRIGGER IF EXISTS messages_ai;
        DROP TRIGGER IF EXISTS messages_ad;
        DROP TABLE IF EXISTS message_content;
        DROP TABLE IF EXISTS message_archive;
        DROP TABLE IF EXISTS messages_fts;
        DROP TABLE IF EXISTS messages;
      `)
    },
  },
  {
    version: 21,
    description: 'add harvest_text column to sessions (issue #18 outcome-based harvesting)',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'harvest_text')) return
      db.exec('ALTER TABLE sessions ADD COLUMN harvest_text TEXT;')
    },
  },
  {
    version: 22,
    description: 'add session_journal table for low-trust harvest candidates (issue #21 P1)',
    up: (db) => {
      const exists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_journal'",
      ).get()
      if (exists) return

      // Pre-check: memories table 必須存在 (v16 建立)。runMigrations 應已順序跑完
      // 前面的 migration; 若不在則 schema 損壞,abort 比 silently 建立 dangling FK 安全。
      const memoriesExists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='memories'",
      ).get()
      if (!memoriesExists) {
        throw new Error(
          'v22 migration requires memories table (created in v16). ' +
          'Schema appears corrupt — restore from pre-v22 backup.',
        )
      }

      // UNIQUE 是 (session_id, content_hash) 不是 content_hash global —— 同
      // session 重 trigger session/end 仍 dedup; 但兩個不同 session 產生同樣
      // outcome cluster 各自存一筆 (Codex review 抓到的 cross-session leakage)。
      // SQLite UNIQUE on nullable column: NULL 互不相等, 所以 sessionId=null 多筆
      // 不會撞 (manual recall_save 走 memories 不會走這條, 影響面小)。
      db.exec(`
        CREATE TABLE session_journal (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          message_id TEXT,
          content TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          score INTEGER NOT NULL,
          reasons_json TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          expires_at TEXT,
          promoted_memory_id INTEGER REFERENCES memories(id),
          project_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX idx_journal_status ON session_journal(status, expires_at);
        CREATE UNIQUE INDEX idx_journal_session_hash ON session_journal(session_id, content_hash);
      `)
    },
  },
  {
    version: 23,
    description: 'add key column to memories for upsert dedup (v0.4.1 Phase 1)',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'key')) return
      db.exec(`
        ALTER TABLE memories ADD COLUMN key TEXT;
        CREATE UNIQUE INDEX idx_memories_project_key
          ON memories (COALESCE(project_id, ''), key)
          WHERE key IS NOT NULL;
      `)
    },
  },
  {
    version: 24,
    description: 'knife-field (v0.5.0): drop session_journal/session_checkpoints/sessions.harvest_text; rebuild message_uuids as dual 64-bit hash (73.6MB → ~14MB)',
    up: (db) => {
      // Dead-pipeline tables — the journal DLQ recorded 0 promotions in its
      // entire history (2026-06-10 audit) and /session/checkpoint had no caller.
      db.exec(`
        DROP TABLE IF EXISTS session_journal;
        DROP TABLE IF EXISTS session_checkpoints;
      `)

      const sessionCols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      if (sessionCols.some(c => c.name === 'harvest_text')) {
        db.exec('ALTER TABLE sessions DROP COLUMN harvest_text;')
      }

      // message_uuids: TEXT uuid PK (36 chars ×3 b-trees) → dual 64-bit hash.
      // uuid_hash INTEGER PRIMARY KEY is the rowid alias — zero autoindex.
      // Skip when already dual-hash (idempotency; also covers a repaired DB
      // where initSchema recreated the table in its final shape).
      const uuidCols = db.prepare('PRAGMA table_info(message_uuids)').all() as Array<{ name: string }>
      if (uuidCols.some(c => c.name === 'uuid_hash')) return

      db.exec(`
        CREATE TABLE message_uuids_new (
          uuid_hash    INTEGER PRIMARY KEY,
          session_hash INTEGER NOT NULL
        );
      `)
      // JS-side rehash: hash64 lives here, not in SQLite. ~400k rows over the
      // sync API completes in seconds. INSERT OR IGNORE keeps first-writer-wins
      // on the astronomically unlikely 64-bit collision.
      const insert = db.prepare(
        'INSERT OR IGNORE INTO message_uuids_new (uuid_hash, session_hash) VALUES (?, ?)',
      )
      const rows = db.prepare(
        'SELECT uuid, session_id FROM message_uuids',
      ).all() as Array<{ uuid: string; session_id: string }>
      for (const r of rows) {
        insert.run(hash64(r.uuid), hash64(r.session_id))
      }
      db.exec(`
        DROP TABLE message_uuids;
        ALTER TABLE message_uuids_new RENAME TO message_uuids;
        CREATE INDEX idx_message_uuids_session ON message_uuids(session_hash);
      `)
    },
  },
  {
    version: 25,
    description: 'injection_log: track which memories were surfaced, by source and session',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS injection_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          session_id TEXT,
          source TEXT NOT NULL,
          injected_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_injection_log_session ON injection_log(session_id);
        CREATE INDEX IF NOT EXISTS idx_injection_log_memory ON injection_log(memory_id);
      `)
    },
  },
  {
    version: 26,
    description: 'memories.origin: separate hand-written memories from extracted ones',
    up: (db) => {
      // Same guard every other ADD COLUMN migration here uses (v2, v5, v7, v10,
      // v11, v21, v23): a DB can reach this with the column already present.
      // The migration-rewind tests restore an older schema_version without
      // undoing later ALTERs, and re-running the backfill below on a live DB
      // would relabel rows the user had since corrected to 'explicit'. Bailing
      // out whole, rather than skipping only the ALTER, is what keeps that safe.
      const cols = db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
      if (cols.some(c => c.name === 'origin')) return

      // Both paths reach saveMemory through recall_save, so the write path
      // cannot tell them apart without being told. Until it was, an extraction
      // landing on an existing key overwrote whatever the user had written
      // there — including its access history, which the upsert resets.
      //
      // DEFAULT 'explicit' is the fail-safe direction: an unlabelled write is
      // treated as the user's and therefore protected. The opposite default
      // would make a forgotten parameter silently destructive.
      db.exec(`
        ALTER TABLE memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'explicit'
          CHECK (origin IN ('explicit', 'agent-inferred'));
      `)
      // Backfill from session_id. This is a proxy and not a recovered label:
      // rows written before this column existed never carried one. It holds on
      // the live corpus because nothing in an interactive session knows its own
      // session id to pass, so every manual save is session-less (86 of 86 on
      // 2026-09-11) while extraction always passes one. A future caller that
      // passes a session id by hand would be mislabelled here — which is why
      // new writes carry the real value instead of being re-derived.
      db.exec(`UPDATE memories SET origin = 'agent-inferred' WHERE session_id IS NOT NULL;`)
    },
  },
  {
    version: 27,
    description: 'force re-index of sessions active since Claude Code 2.1.300 (request-replay records were indexed as messages)',
    up: (db) => {
      // Claude Code 2.1.300 (published to npm 2026-10-14T14:27Z) writes
      // api-request, api-request-shape and api-request-blob records into
      // transcripts, and the parser counted every one of them as a message.
      // Only a session written to after that release can hold them, so
      // ended_at bounds the repair; cutting at the start of the release day
      // costs a few extra re-indexes and nothing else. A session whose
      // transcript Claude Code has since deleted keeps its inflated counts:
      // the DB holds no messages to recount.
      //
      // Both tables, because subagents are re-indexed off
      // subagent_sessions.file_mtime, not off their row in sessions.
      db.exec("UPDATE sessions SET file_mtime = NULL WHERE ended_at >= '2026-10-14'")
      db.exec("UPDATE subagent_sessions SET file_mtime = NULL WHERE ended_at >= '2026-10-14'")
    },
  },
  {
    version: 28,
    description: 'memories.original_content: keep the text compression overwrites',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>
      if (!cols.some(c => c.name === 'original_content')) {
        // No backfill. Rows already compressed have lost their text, and copying
        // the stub here would present it as the original. NULL says it is gone.
        db.exec('ALTER TABLE memories ADD COLUMN original_content TEXT')
      }
      // These two triggers are the only place that maintains original_content.
      // They live in the database because daemons and MCP servers still running
      // an older version write to this file too, and their code does not know
      // the column: without this, an old daemon would discard the text, and an
      // old upsert would leave the previous text behind to be served as the new.
      //
      // Leaving level 0 is the only moment content is still the original.
      // L1 -> L2 matches neither trigger, so a stub is never stored as one.
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS memories_keep_original
        AFTER UPDATE OF compression_level ON memories
        WHEN OLD.compression_level = 0 AND NEW.compression_level > 0
        BEGIN
          UPDATE memories SET original_content = OLD.content WHERE id = NEW.id;
        END;

        CREATE TRIGGER IF NOT EXISTS memories_clear_original
        AFTER UPDATE OF compression_level ON memories
        WHEN NEW.compression_level = 0
        BEGIN
          UPDATE memories SET original_content = NULL WHERE id = NEW.id;
        END;
      `)
    },
  },
]

export class Database {
  private db: BetterSqlite3.Database
  private readonly dbPath: string

  /** Subagent 排除子查詢：用於所有面向使用者的 query，只顯示主 session */
  private static readonly EXCLUDE_SUBAGENTS = 'NOT IN (SELECT id FROM subagent_sessions)'

  /** A topic appearing in more than this share of a project's memories carries
   *  no discriminating signal and is excluded from prompt-relevance lookup.
   *  Held as a share rather than a count so it survives corpus growth.
   *  Calibrated against the live distribution, where topics above this line
   *  were function words (`when` in 302 of 742 memories, `only` 166,
   *  `before` 136) and the ones below were real subjects.
   *
   *  The corpus is the same set the query can actually return — project-scoped
   *  and subagent-free. Counting memories that are never candidates would
   *  inflate both the denominator and each topic's frequency, pushing genuinely
   *  rare topics over the threshold and silently dropping them.
   *
   *  Measured per project, not globally: one database holds every project, so a
   *  global count lets an unrelated project's vocabulary decide what this one
   *  can recall — a topic used once here and 300 times elsewhere would be
   *  discarded as noise. Scoping it costs recall breadth (measured: 175 topics
   *  filtered rather than 137) because the denominator shrinks, which is the
   *  correct trade: those are words that carry no signal *here*. */
  private static readonly PROMPT_TOPIC_MAX_SHARE = 0.05

  /** Floor under the share threshold above. A share alone collapses on small
   *  corpora — at 20 memories the threshold is 1, so any topic appearing twice
   *  is discarded and a new project can recall almost nothing. Three keeps
   *  small projects usable while still dropping anything genuinely ubiquitous. */
  private static readonly PROMPT_TOPIC_MIN_FLOOR = 3

  /** Effective confidence with exponential decay and access-extended half-life.
   *  Assumes `m` is the memories alias.
   *    age_days   = MAX(0, julianday(now) − julianday(COALESCE(last_accessed, created_at)))
   *    half_life  = 7 + 7 · (min(k, 4) + 2.5 · ln(1 + max(0, k − 4)))  days
   *                 k ≤ 4: identical to original (7, 14, 21, 28, 35 d)
   *                 k = 10 → ~69 d, k = 50 → ~102 d, k = 302 → ~135 d
   *    effective  = confidence · exp(−ln 2 · age_days / half_life)
   *  Requires exp(), ln(), and sqrt() user functions registered in the constructor. */
  private static readonly EFFECTIVE_CONFIDENCE = `(
    m.confidence * exp(
      -0.6931471805599453 *
      MAX(0.0, julianday('now') - julianday(COALESCE(m.last_accessed, m.created_at))) /
      (7.0 + 7.0 * (MIN(m.access_count, 4) + 2.5 * ln(1.0 + MAX(0, m.access_count - 4))))
    )
  )`

  /** Tier 0 relevance band: a memory is in-band when its share of topics that
   *  intersect the current project reaches this ratio. Deliberately a binary
   *  band and not a continuous score — a near-unique score per memory would
   *  make rotation fire only on exact ties, trading a confidence monopoly for
   *  a relevance monopoly. Public so tests assert against it instead of
   *  re-hardcoding the number. */
  static readonly TIER0_RELEVANCE_RATIO = 0.5

  /** Rank floor under the ratio above: the top N by ratio are in-band even when
   *  none reach the threshold. Not a corner case — measured 2026-08-24, 63 of
   *  80 projects hold fewer than N memories above the ratio, and in 52 of those
   *  the candidate pool is still larger than N, so the floor is what actually
   *  selects. Without it their relevance key is inert and ordering degrades to
   *  plain rotation. It also stops a project whose top bucket holds only two or
   *  three memories from letting those hold the slots forever. */
  static readonly TIER0_RELEVANCE_MIN_POOL = 12

  constructor(dbPath: string) {
    this.dbPath = dbPath
    // :memory: 不需要建目錄
    if (dbPath !== ':memory:') {
      ensureCcrecallDir(path.dirname(dbPath))
    }
    this.db = new BetterSqlite3(dbPath)
    // #95: better-sqlite3 creates the file at the process umask — 0644 on a
    // default macOS install, which is world-readable and holds every memory and
    // session title in the database. Done before the first pragma so the
    // -wal/-shm sidecars, which SQLite creates from the main file's mode,
    // inherit 0600 rather than being secured after they already exist.
    if (dbPath !== ':memory:') {
      secureCcrecallFile(dbPath)
    }
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    // Phase 4b: register exp() as a user function for effective-confidence decay
    // in ORDER BY. SQLite's built-in math functions require a special compile flag
    // that better-sqlite3 does not enable by default.
    // Return NULL (not NaN) for non-finite inputs so ORDER BY sorts the row last
    // instead of first — SQLite treats NaN REAL values as larger than all finite
    // numbers in DESC ordering, which would let a corrupt row dominate recall.
    this.db.function('exp', { deterministic: true }, (x: unknown): number | null => {
      if (typeof x !== 'number' || !Number.isFinite(x)) return null
      return Math.exp(x)
    })
    this.db.function('ln', { deterministic: true }, (x: unknown): number | null => {
      if (typeof x !== 'number' || !Number.isFinite(x) || x <= 0) return null
      return Math.log(x)
    })
    this.db.function('sqrt', { deterministic: true }, (x: unknown): number | null => {
      if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) return null
      return Math.sqrt(x)
    })
    this.initSchema()
    this.runMigrations()
  }

  close(): void {
    this.db.close()
  }

  /** Run `PRAGMA wal_checkpoint(TRUNCATE)`. Flushes WAL frames into the main
   *  DB and resets the WAL file to 0 bytes — this is the only checkpoint mode
   *  that actually shrinks the WAL file on disk (PASSIVE/FULL leave the file
   *  at its peak size for frame reuse). Briefly waits for active readers to
   *  release their snapshots, so call from write-batch boundaries (e.g. end
   *  of `runIndexer`) where short reader stalls are acceptable. Bounds WAL
   *  growth on long-uptime daemons (issue #11). */
  checkpointTruncate(): { busy: number; checkpointed: number } {
    const rows = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; checkpointed: number }>
    return { busy: rows[0].busy, checkpointed: rows[0].checkpointed }
  }

  /** Run `PRAGMA integrity_check` on a FRESH short-lived readonly connection
   *  rather than this long-lived one. Returns `['ok']` on a clean DB, otherwise
   *  one line per issue (e.g. 'row 48 missing from index idx_memories_access').
   *  Consumed by IntegrityMonitor.
   *
   *  Why fresh: the daemon's long-lived connection accumulates page-cache state
   *  that, under concurrent writes to the external-content FTS5 table
   *  `memories_fts` (content='memories'), makes integrity_check report
   *  false-positive 'malformed inverted index' while the on-disk index is
   *  actually healthy. Confirmed 2026-06-16: a daemon restart cleared a
   *  4.5h-persistent false→true, with the disk verified ok across 112
   *  fresh-connection samples throughout. A fresh connection carries no such
   *  drift, so the check reflects true on-disk state (it reads committed WAL
   *  frames too, so nothing is missed). Opens readonly + one pragma + closes:
   *  zero writes to the main DB.
   *
   *  In-memory / temp DBs (better-sqlite3 sets db.memory=true for ':memory:',
   *  '', and other anonymous forms) cannot be opened readonly and have no
   *  shareable on-disk file — a second connection would be a different empty DB.
   *  Fall back to the live connection there: tests only; the daemon always uses
   *  a file path. */
  integrityCheck(): string[] {
    if (this.db.memory) {
      const rows = this.db.pragma('integrity_check') as Array<{ integrity_check: string }>
      return rows.map(r => r.integrity_check)
    }
    const fresh = new BetterSqlite3(this.dbPath, { readonly: true })
    try {
      fresh.pragma('busy_timeout = 5000')
      const rows = fresh.pragma('integrity_check') as Array<{ integrity_check: string }>
      return rows.map(r => r.integrity_check)
    } finally {
      fresh.close()
    }
  }

  /** ⚠️ 測試專用：接受任意 SQL，禁止接到 IPC handler */
  rawAll<T>(sql: string): T[] {
    return this.db.prepare(sql).all() as T[]
  }

  /** ⚠️ 測試專用：執行 DDL/DML，禁止接到 IPC handler */
  rawExec(sql: string): void {
    this.db.exec(sql)
  }

  private initSchema(): void {
    // Tables that exist at every schema version — safe to always CREATE IF NOT EXISTS.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        session_count INTEGER DEFAULT 0,
        last_activity_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT,
        message_count INTEGER DEFAULT 0,
        file_path TEXT NOT NULL,
        file_size INTEGER,
        file_mtime TEXT,
        started_at TEXT,
        ended_at TEXT,
        archived INTEGER DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS session_files (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        operation TEXT NOT NULL,
        count INTEGER DEFAULT 1,
        first_seen_seq INTEGER,
        last_seen_seq INTEGER,
        PRIMARY KEY (session_id, file_path, operation)
      );

      CREATE TABLE IF NOT EXISTS subagent_sessions (
        id TEXT PRIMARY KEY,
        parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_type TEXT,
        file_path TEXT NOT NULL,
        file_size INTEGER,
        file_mtime TEXT,
        message_count INTEGER DEFAULT 0,
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_files_path ON session_files(file_path);
      CREATE INDEX IF NOT EXISTS idx_session_files_session ON session_files(session_id);
      CREATE INDEX IF NOT EXISTS idx_subagent_parent ON subagent_sessions(parent_session_id);

      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now')),
        description TEXT
      );
    `)

    const hasBaseline = this.db.prepare('SELECT version FROM schema_version WHERE version = 0').get()
    if (!hasBaseline) {
      this.db.prepare("INSERT OR IGNORE INTO schema_version (version, description) VALUES (0, 'baseline')").run()
    }

    const current = (this.db.prepare(
      'SELECT MAX(version) AS v FROM schema_version',
    ).get() as { v: number | null })?.v ?? 0

    if (current < 20) {
      // Pre-v20 legacy schema — migrations v1..v19 assume these tables exist
      // (v19 rebuilds messages_fts from messages, etc.). Only create them on
      // a DB that hasn't yet reached v20. Once v20 runs and drops them,
      // reopening with `current >= 20` MUST NOT recreate them, or the
      // destructive migration silently un-persists on every restart.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          type TEXT NOT NULL,
          role TEXT,
          content_text TEXT,
          has_tool_use INTEGER DEFAULT 0,
          has_tool_result INTEGER DEFAULT 0,
          tool_names TEXT,
          timestamp TEXT,
          sequence INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS message_content (
          message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          content_json TEXT
        );

        CREATE TABLE IF NOT EXISTS message_archive (
          message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          raw_json TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, sequence);
      `)

      const ftsExists = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='messages_fts'",
      ).get()
      if (!ftsExists) {
        this.db.exec(`
          CREATE VIRTUAL TABLE messages_fts USING fts5(
            content_text,
            content='messages',
            content_rowid='id',
            tokenize='unicode61'
          );
          CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, content_text) VALUES (new.id, new.content_text);
          END;
          CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, content_text) VALUES ('delete', old.id, old.content_text);
          END;
        `)
      }
    } else {
      // v20+ baseline — message_uuids carries the UUID dedup set. DDL is the
      // v24 dual-hash shape: on a v20–v23 DB the table already exists so this
      // is a no-op (v24 migration handles the rebuild); it only materialises
      // when repairing a DB whose table went missing, and then the v24
      // migration's shape check skips the rebuild.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS message_uuids (
          uuid_hash    INTEGER PRIMARY KEY,
          session_hash INTEGER NOT NULL
        );
      `)
      // Index only when the table is dual-hash: a v20–v23 table awaiting the
      // v24 rebuild has no session_hash column, and indexing it here would
      // throw. The rebuild recreates the index itself.
      const uuidCols = this.db.prepare('PRAGMA table_info(message_uuids)').all() as Array<{ name: string }>
      if (uuidCols.some(c => c.name === 'session_hash')) {
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_message_uuids_session ON message_uuids(session_hash);')
      }
    }
  }

  /** 依序執行尚未套用的 migrations */
  private runMigrations(): void {
    const current = this.getSchemaVersion()

    // v20 destructively drops 4 tables (~700 MB on mature DBs). Snapshot the
    // file before attempting so non-SQL failures (disk full, segfault, WAL
    // corruption) don't orphan data. SQL errors are covered by transaction
    // auto-rollback; this guards the rest. Guard covers any DB that has run
    // at least one migration (current > 0) — so a user jumping from v15 or
    // v18 directly to v20 also gets a backup. Fresh DBs (current === 0)
    // race from 0 → 20 on an empty schema and have nothing worth saving.
    if (current > 0 && current < 20 && this.dbPath !== ':memory:') {
      const backupPath = this.dbPath + '.pre-v20.bak'
      if (!existsSync(backupPath)) {
        // Flush WAL pages into the main file first. `copyFileSync` on its
        // own misses any committed-but-uncheckpointed pages living in the
        // -wal sidecar; TRUNCATE checkpoint forces them out so the backup
        // is a complete, restorable snapshot.
        this.db.pragma('wal_checkpoint(TRUNCATE)')
        copyFileSync(this.dbPath, backupPath)
        console.log(`[ccRecall] Pre-v20 backup created at ${backupPath}`)
      }
    }

    for (const m of migrations) {
      if (m.version <= current) continue
      const migrate = this.db.transaction(() => {
        // Another process may have applied it while this one waited for the lock.
        if (this.getSchemaVersion() >= m.version) return
        m.up(this.db)
        this.db.prepare('INSERT INTO schema_version (version, description) VALUES (?, ?)').run(m.version, m.description)
      })
      // IMMEDIATE for the reason given in saveMemory: most migrations read the
      // schema before writing, and SQLite skips busy_timeout when a read
      // transaction upgrades to a write.
      migrate.immediate()
    }
    // Post-migration VACUUM is user-driven. Auto-VACUUM on a ~700 MB DB froze
    // daemon startup for minutes; users run `sqlite3 <db> 'VACUUM'` when ready.
  }

  /** 取得目前 schema 版本 */
  getSchemaVersion(): number {
    const row = this.db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null }
    return row?.v ?? 0
  }

  // ── Projects ──

  upsertProject(id: string, displayName: string): void {
    this.db.prepare(`
      INSERT INTO projects (id, display_name)
      VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name
    `).run(id, displayName)
  }

  getMainSessionCount(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS c FROM sessions WHERE id ${Database.EXCLUDE_SUBAGENTS}`,
    ).get() as { c: number }
    return row.c
  }

  updateProjectStats(projectId: string): void {
    this.db.prepare(`
      UPDATE projects SET
        session_count = (SELECT COUNT(*) FROM sessions WHERE project_id = ? AND id ${Database.EXCLUDE_SUBAGENTS}),
        last_activity_at = (SELECT MAX(ended_at) FROM sessions WHERE project_id = ? AND id ${Database.EXCLUDE_SUBAGENTS})
      WHERE id = ?
    `).run(projectId, projectId, projectId)
  }

  getProjects(): Project[] {
    const rows = this.db.prepare(
      'SELECT id, display_name, session_count, last_activity_at FROM projects ORDER BY last_activity_at DESC',
    ).all() as Array<{
      id: string
      display_name: string
      session_count: number
      last_activity_at: string | null
    }>

    return rows.map(r => ({
      id: r.id,
      displayName: r.display_name,
      sessionCount: r.session_count,
      lastActivityAt: r.last_activity_at,
    }))
  }

  // ── Sessions ──

  getSessionMtime(sessionId: string): string | null {
    const row = this.db.prepare(
      'SELECT file_mtime FROM sessions WHERE id = ?',
    ).get(sessionId) as { file_mtime: string } | undefined

    return row?.file_mtime ?? null
  }

  getSessions(projectId: string): SessionMeta[] {
    // instr(id,'/') mirrors getLastSession's registry-timing guard (v0.4.8):
    // a subagent row can momentarily lack its subagent_sessions registration,
    // and composite "<parent>/agent-…" ids are never main sessions.
    const rows = this.db.prepare(
      `SELECT ${SESSION_SELECT_COLUMNS}
       FROM sessions
       WHERE project_id = ?
         AND id ${Database.EXCLUDE_SUBAGENTS}
         AND instr(id, '/') = 0
       ORDER BY started_at DESC`,
    ).all(projectId) as SessionRow[]

    return rows.map(mapSessionRow)
  }

  /**
   * The row filters every last-session lookup shares. Kept in one string so
   * the case-insensitive fallback below cannot drift into a second, weaker
   * copy of the guards — only the project_id comparison differs between them.
   *
   * instr(id,'/') guards the registry-timing window (observed 2026-07-13):
   * a subagent row can exist in sessions while its subagent_sessions row is
   * momentarily absent, so EXCLUDE_SUBAGENTS alone lets "<parent>/agent-…"
   * shadow the real last session. Composite ids are never main sessions —
   * main ids come from top-level JSONL filenames, which cannot contain '/'.
   * archived rows are excluded too: their JSONL is gone from disk, so they
   * cannot be "the session that just closed" this endpoint exists to find.
   */
  private static readonly LAST_SESSION_GUARDS = `
    AND id ${Database.EXCLUDE_SUBAGENTS}
    AND instr(id, '/') = 0
    AND archived = 0`

  private lastSessionFor(projectId: string): SessionMeta | null {
    const row = this.db.prepare(
      `SELECT ${SESSION_SELECT_COLUMNS}
       FROM sessions
       WHERE project_id = ?
         ${Database.LAST_SESSION_GUARDS}
       ORDER BY started_at DESC
       LIMIT 1`,
    ).get(projectId) as SessionRow | undefined
    return row ? mapSessionRow(row) : null
  }

  getLastSession(projectId: string): SessionMeta | null {
    const exact = this.lastSessionFor(projectId)
    if (exact) return exact

    // Case-insensitive fallback (2026-09-21). macOS APFS is case-insensitive,
    // so `cd ~/notes` succeeds against a directory really named `Notes` and
    // $PWD keeps what the user typed. Claude Code names its project folder
    // from the real path, so the extraction wrapper derives `-Users-…-notes`
    // while the indexed id is `-Users-…-Notes`.
    // resolveProjectId is a pure encoder and cannot see the discrepancy; the
    // exact match above then misses and the wrapper logs `reason=no-session-id`
    // and skips extraction with nothing reporting an error. Half of the
    // classifiable skips in the telemetry (7 of 14 carrying a cwd) were this.
    //
    // It stays a FALLBACK: on a case-sensitive filesystem `/foo` and `/Foo`
    // are genuinely different projects, so an exact hit always wins and an
    // ambiguous match resolves to nothing rather than extracting the wrong
    // project's session. NOCASE folds ASCII only, which is all a project id
    // can hold — resolveProjectId has already reduced every other character,
    // CJK included, to '-'. The scan is unindexed (idx_sessions_project is
    // BINARY), so it is deliberately confined to the miss path.
    const variants = this.db.prepare(
      `SELECT DISTINCT project_id
       FROM sessions
       WHERE project_id = ? COLLATE NOCASE
         ${Database.LAST_SESSION_GUARDS}`,
    ).all(projectId) as { project_id: string }[]

    if (variants.length !== 1) return null
    return this.lastSessionFor(variants[0].project_id)
  }

  getSessionById(sessionId: string): SessionMeta | null {
    const row = this.db.prepare(
      `SELECT ${SESSION_SELECT_COLUMNS}
       FROM sessions
       WHERE id = ?`,
    ).get(sessionId) as SessionRow | undefined

    return row ? mapSessionRow(row) : null
  }

  /** 將 DB 中不在 keepIds 集合的 session 標記為 archived（JSONL 已從磁碟消失），排除 subagent sessions */
  archiveStaleSessionsExcept(keepIds: Set<string>): void {
    const allRows = this.db.prepare(`SELECT id FROM sessions WHERE archived = 0 AND id ${Database.EXCLUDE_SUBAGENTS}`).all() as Array<{ id: string }>
    const archiveStmt = this.db.prepare('UPDATE sessions SET archived = 1 WHERE id = ?')
    const doArchive = this.db.transaction(() => {
      for (const row of allRows) {
        if (!keepIds.has(row.id)) {
          archiveStmt.run(row.id)
        }
      }
    })
    doArchive()
  }

  /** 一次取得所有 session 的 file_mtime + archived 狀態（增量索引批次比對用） */
  getAllSessionMtimes(): Map<string, { mtime: string; archived: boolean }> {
    const rows = this.db.prepare('SELECT id, file_mtime, archived FROM sessions').all() as Array<{ id: string; file_mtime: string; archived: number }>
    const map = new Map<string, { mtime: string; archived: boolean }>()
    for (const r of rows) {
      map.set(r.id, { mtime: r.file_mtime, archived: r.archived === 1 })
    }
    return map
  }

  // ── Subagent sessions ──

  /** 寫入 subagent session 記錄（upsert：重複 id 更新 mtime/count） */
  indexSubagentSession(params: {
    id: string
    parentSessionId: string
    agentType: string | null
    filePath: string
    fileSize: number | null
    fileMtime: string | null
    messageCount: number
    startedAt: string | null
    endedAt: string | null
  }): void {
    this.db.prepare(`
      INSERT INTO subagent_sessions (id, parent_session_id, agent_type, file_path, file_size, file_mtime, message_count, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_type = excluded.agent_type,
        file_size = excluded.file_size,
        file_mtime = excluded.file_mtime,
        message_count = excluded.message_count,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at
    `).run(
      params.id, params.parentSessionId, params.agentType,
      params.filePath, params.fileSize, params.fileMtime,
      params.messageCount, params.startedAt, params.endedAt,
    )
  }

  /** 取得指定 parent session 下的所有 subagent sessions */
  getSubagentSessions(parentSessionId: string): SubagentSession[] {
    const rows = this.db.prepare(
      `SELECT id, parent_session_id, agent_type, file_path, file_size, file_mtime,
              message_count, started_at, ended_at, created_at
       FROM subagent_sessions WHERE parent_session_id = ? ORDER BY started_at`,
    ).all(parentSessionId) as Array<{
      id: string
      parent_session_id: string
      agent_type: string | null
      file_path: string
      file_size: number | null
      file_mtime: string | null
      message_count: number
      started_at: string | null
      ended_at: string | null
      created_at: string
    }>

    return rows.map(r => ({
      id: r.id,
      parentSessionId: r.parent_session_id,
      agentType: r.agent_type,
      filePath: r.file_path,
      fileSize: r.file_size,
      fileMtime: r.file_mtime,
      messageCount: r.message_count,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      createdAt: r.created_at,
    }))
  }

  /** 刪除指定 parent session 的所有 subagent sessions */
  deleteSubagentSessions(parentSessionId: string): void {
    this.db.prepare('DELETE FROM subagent_sessions WHERE parent_session_id = ?').run(parentSessionId)
  }

  /** 刪除單一 subagent session。v24: message_uuids 無 FK CASCADE，手動清除。 */
  deleteSubagentSession(subagentId: string): void {
    const doDelete = this.db.transaction(() => {
      this.db.prepare('DELETE FROM session_files WHERE session_id = ?').run(subagentId)
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(subagentId)
      this.db.prepare('DELETE FROM message_uuids WHERE session_hash = ?').run(hash64(subagentId))
      this.db.prepare('DELETE FROM subagent_sessions WHERE id = ?').run(subagentId)
    })
    doDelete()
  }

  /** 取得指定 parent session 的所有 subagent ID */
  getSubagentSessionIds(parentSessionId: string): string[] {
    const rows = this.db.prepare('SELECT id FROM subagent_sessions WHERE parent_session_id = ?').all(parentSessionId) as Array<{ id: string }>
    return rows.map(r => r.id)
  }

  /** 在單一 transaction 中執行多個 DB 操作 */
  runTransaction(fn: () => void): void {
    const tx = this.db.transaction(fn)
    tx()
  }

  /** 一次取得所有 subagent sessions 的 file_mtime（增量比對用） */
  getAllSubagentMtimes(): Map<string, string> {
    const rows = this.db.prepare('SELECT id, file_mtime FROM subagent_sessions').all() as Array<{ id: string; file_mtime: string | null }>
    const map = new Map<string, string>()
    for (const r of rows) {
      if (r.file_mtime) map.set(r.id, r.file_mtime)
    }
    return map
  }

  // ── UUID dedup helper ──

  /** Q1 (2026-09-11): is this uuid a message the cited session actually holds?
   *
   *  ⚠️ Existence and ownership only. `true` does NOT mean the cited message
   *  supports the memory — the extraction model chose the citation and nothing
   *  here compares the two texts. cairn-memory states the same boundary in its
   *  own extract prompt ("selecting an index is not proof of entailment"); we
   *  keep the weaker claim rather than implying a stronger one. Checking
   *  entailment needs the message text stored beside the memory, which is the
   *  receipts design this deliberately is not.
   *
   *  What it does buy: a fabricated uuid cannot enter the column. That is the
   *  whole reason `message_id` is worth filling — a provenance field that can
   *  hold invented values is worse than an empty one, because it reads as
   *  evidence.
   *
   *  A null sessionId (hand-written recall_save) drops to existence-only.
   *  Ownership is unverifiable without a session, and refusing outright would
   *  close the column to the one write path a human actually uses. */
  hasMessageUuid(uuid: string | null | undefined, sessionId: string | null): boolean {
    const normalised = normaliseMessageUuid(uuid)
    if (normalised === null) return false
    // SELECT 1, never the hash itself: reading a uuid_hash back would need
    // .safeIntegers(true) to survive values beyond 2^53 (see getExistingUuids).
    // Binding a BigInt needs no such flag — indexSession already does it.
    const row = sessionId
      ? this.db.prepare(
        'SELECT 1 AS ok FROM message_uuids WHERE uuid_hash = ? AND session_hash = ?',
      ).get(hash64(normalised), hash64(sessionId))
      : this.db.prepare(
        'SELECT 1 AS ok FROM message_uuids WHERE uuid_hash = ?',
      ).get(hash64(normalised))
    return row !== undefined
  }

  /** 查詢 DB 中已存在的 uuid（用於跨 session 去重 resumed session replay）。
   *  v24: message_uuids 只存 64-bit hash，查詢以 hash 比對、以 Map 反查還原
   *  原 uuid — 簽名與回傳不變，indexer 端零改動。 */
  getExistingUuids(uuids: string[], excludeSessionId: string): Set<string> {
    const result = new Set<string>()
    const excludeHash = hash64(excludeSessionId)
    for (let i = 0; i < uuids.length; i += 500) {
      const chunk = uuids.slice(i, i + 500)
      const byHash = new Map<bigint, string>()
      for (const u of chunk) byHash.set(hash64(u), u)
      const hashes = [...byHash.keys()]
      const placeholders = hashes.map(() => '?').join(',')
      // safeIntegers is load-bearing: without it uuid_hash values beyond 2^53
      // come back as lossy numbers and the Map lookup misses every row.
      const rows = this.db.prepare(
        `SELECT uuid_hash FROM message_uuids WHERE session_hash != ? AND uuid_hash IN (${placeholders})`,
      ).safeIntegers(true).all(excludeHash, ...hashes) as Array<{ uuid_hash: bigint }>
      for (const r of rows) {
        const uuid = byHash.get(r.uuid_hash)
        if (uuid !== undefined) result.add(uuid)
      }
    }
    return result
  }

  // ── Atomic session indexing ──

  indexSession(params: IndexSessionParams): void {
    const doIndex = this.db.transaction(() => {
      // 清除 sessions_fts 中的舊資料（external content 模式需手動維護）
      const oldSession = this.db.prepare('SELECT rowid, title, tags, files_touched, summary_text, intent_text FROM sessions WHERE id = ?').get(params.sessionId) as
        { rowid: number; title: string | null; tags: string | null; files_touched: string | null; summary_text: string | null; intent_text: string | null } | undefined
      if (oldSession) {
        this.db.prepare(
          "INSERT INTO sessions_fts(sessions_fts, rowid, title, tags, files_touched, summary_text, intent_text) VALUES ('delete', ?, ?, ?, ?, ?, ?)",
        ).run(oldSession.rowid, oldSession.title ?? '', oldSession.tags ?? '', oldSession.files_touched ?? '', oldSession.summary_text ?? '', oldSession.intent_text ?? '')
      }
      this.db.prepare('DELETE FROM session_files WHERE session_id = ?').run(params.sessionId)
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(params.sessionId)
      // v24: message_uuids no longer has an FK to sessions (hash columns can't
      // reference TEXT ids) — clear this session's registrations manually so a
      // reindex re-registers from scratch instead of stacking stale hashes.
      this.db.prepare('DELETE FROM message_uuids WHERE session_hash = ?').run(hash64(params.sessionId))
      this.upsertProject(params.projectId, params.projectDisplayName)
      // 計算 token 彙總
      let totalInput = 0
      let totalOutput = 0
      for (const m of params.messages) {
        if (m.inputTokens != null) totalInput += m.inputTokens
        if (m.outputTokens != null) totalOutput += m.outputTokens
      }
      const insertResult = this.db.prepare(`
        INSERT INTO sessions (id, project_id, title, message_count, file_path, file_size, file_mtime, started_at, ended_at,
          summary_text, intent_text, outcome_status, outcome_signals, duration_seconds, active_duration_seconds, summary_version,
          tags, files_touched, tools_used, total_input_tokens, total_output_tokens)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        params.sessionId, params.projectId, params.title, params.messageCount,
        params.filePath, params.fileSize, params.fileMtime,
        params.startedAt, params.endedAt,
        params.summaryText ?? null, params.intentText ?? null,
        params.outcomeStatus ?? null, params.outcomeSignals ?? null,
        params.durationSeconds ?? null, params.activeDurationSeconds ?? null, params.summaryVersion ?? null,
        params.tags ?? null,
        params.filesTouched ?? null, params.toolsUsed ?? null,
        totalInput || null, totalOutput || null,
      )
      // 新增 sessions_fts 條目（用 INSERT 回傳的 rowid 避免多餘查詢）
      this.db.prepare(
        'INSERT INTO sessions_fts(rowid, title, tags, files_touched, summary_text, intent_text) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(insertResult.lastInsertRowid, params.title ?? '', params.tags ?? '', params.filesTouched ?? '', params.summaryText ?? '', params.intentText ?? '')
      // 寫入 session_files
      if (params.sessionFiles && params.sessionFiles.length > 0) {
        const insertFile = this.db.prepare(`
          INSERT INTO session_files (session_id, file_path, operation, count, first_seen_seq, last_seen_seq)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        for (const f of params.sessionFiles) {
          insertFile.run(params.sessionId, f.filePath, f.operation, f.count, f.firstSeenSeq, f.lastSeenSeq)
        }
      }
      // message_uuids: 寫入 uuid 登記表（雙 hash），供跨 session replay dedup 查詢。
      // 舊登記已在本 transaction 開頭手動 DELETE。INSERT OR IGNORE 保持「先寫者
      // 擁有 uuid」語義（uuid_hash 為 PK；他 session 已登記或本 session 重複皆略過）。
      const insertUuid = this.db.prepare(
        'INSERT OR IGNORE INTO message_uuids (uuid_hash, session_hash) VALUES (?, ?)',
      )
      const sessionHash = hash64(params.sessionId)
      for (const m of params.messages) {
        if (m.uuid != null) {
          insertUuid.run(hash64(m.uuid), sessionHash)
        }
      }
    })

    doIndex()
  }

  // ── FTS5 Search ──

  static readonly SEARCH_PAGE_SIZE = 30

  /** Cap for short-token LIKE fallback. Each token contributes 1 (memories)
   *  or 5 (sessions) bind params; an unbounded query would let a caller pass
   *  N=10000 tokens and stall the event loop in `prepare()` or hit
   *  SQLITE_MAX_VARIABLE_NUMBER. 20 covers any realistic search query. */
  private static readonly MAX_FALLBACK_TOKENS = 20

  private static readonly VALID_OUTCOMES = new Set(['committed', 'tested', 'in-progress', 'quick-qa'])
  private static parseOutcomeStatus(v: string | null): OutcomeStatus {
    return v && Database.VALID_OUTCOMES.has(v) ? v as OutcomeStatus : null
  }

  /** FTS5 安全引號包裹：所有 token 無條件包引號，防止 operator injection。
   *  `joiner` 只決定 token 之間的連接語意，不影響引號保護。 */
  private static fts5Quote(query: string, joiner: string): string {
    return query.split(/\s+/).filter(Boolean).map(token =>
      `"${token.replace(/"/g, '""')}"`,
    ).join(joiner)
  }

  /** AND 語意（FTS5 以空白為隱含 AND）。用於 session 搜尋：使用者在已知的
   *  語料裡用關鍵字**收窄**範圍，多打一個詞是為了濾掉雜訊。 */
  private static fts5QuoteIfNeeded(query: string): string {
    return Database.fts5Quote(query, ' ')
  }

  /** OR 語意。用於記憶檢索：呼叫端被明確要求「give MORE terms rather than
   *  fewer」，前提是多給的詞會**放寬**召回、再由 BM25 依命中詞數排序。掛回
   *  隱含 AND 會讓詞越多結果越少，一路收斂到零命中——而且失敗長相是
   *  `No memories found`，與「真的沒有這筆記憶」無法區分。 */
  private static fts5QuoteOrJoin(query: string): string {
    return Database.fts5Quote(query, ' OR ')
  }

  /** LIKE pattern builder for fallback. Escapes SQL LIKE wildcards so user
   *  input `%` / `_` / `\` are treated as literals. Used with `LIKE ? ESCAPE '\'`. */
  private static likePattern(query: string): string {
    return '%' + query.replace(/[\\%_]/g, '\\$&') + '%'
  }

  /** True iff any whitespace-separated token in the query is shorter than 3
   *  characters, which the trigram tokenizer cannot index. Applies to every
   *  language — 2-char Latin acronyms like `UI` / `DB` fail just as hard as
   *  2-char CJK like `記憶`. Gates the LIKE fallback path. */
  private static hasShortToken(query: string): boolean {
    return query.trim().split(/\s+/).some(t => t.length > 0 && t.length < 3)
  }

  /** 搜尋 session 標題 / 標籤 / 檔案路徑 / 摘要 / 意圖 */
  searchSessions(query: string, projectId?: string | null, offset = 0, limit = Database.SEARCH_PAGE_SIZE, options?: SearchOptions): SessionSearchPage {
    limit = Math.min(limit, 100)
    const rawQuery = query
    query = Database.fts5QuoteIfNeeded(query)
    try {
      let sql = `
        SELECT
          s.id AS session_id,
          s.title AS session_title,
          s.project_id,
          p.display_name AS project_name,
          s.tags,
          s.files_touched,
          snippet(sessions_fts, -1, x'EE8080', x'EE8081', '...', 128) AS snippet,
          s.started_at,
          s.outcome_status
        FROM sessions_fts
        JOIN sessions s ON s.rowid = sessions_fts.rowid
        JOIN projects p ON p.id = s.project_id
        WHERE sessions_fts MATCH ?
          AND s.id ${Database.EXCLUDE_SUBAGENTS}
      `
      const params: (string | number | null)[] = [query]

      if (projectId) {
        sql += ' AND s.project_id = ?'
        params.push(projectId)
      }
      if (options?.dateFrom) {
        sql += ' AND date(s.started_at) >= ?'
        params.push(options.dateFrom)
      }
      if (options?.dateTo) {
        sql += ' AND date(s.started_at) <= ?'
        params.push(options.dateTo)
      }

      sql += options?.sortBy === 'date' ? ' ORDER BY s.started_at DESC, s.rowid DESC' : ' ORDER BY rank, s.rowid DESC'
      sql += ' LIMIT ? OFFSET ?'
      params.push(limit + 1, offset)

      const rows = this.db.prepare(sql).all(...params) as Array<{
        session_id: string
        session_title: string | null
        project_id: string
        project_name: string
        tags: string | null
        files_touched: string | null
        snippet: string
        started_at: string | null
        outcome_status: string | null
      }>

      if (rows.length === 0 && Database.hasShortToken(rawQuery)) {
        return this.searchSessionsFallback(rawQuery, projectId, offset, limit, options)
      }

      const hasMore = rows.length > limit
      if (hasMore) rows.pop()
      const results = rows.map(r => ({
        sessionId: r.session_id,
        sessionTitle: r.session_title,
        projectId: r.project_id,
        projectName: r.project_name,
        tags: r.tags,
        filesTouched: r.files_touched,
        snippet: r.snippet,
        startedAt: r.started_at,
        outcomeStatus: Database.parseOutcomeStatus(r.outcome_status),
      }))

      return { results, offset, hasMore }
    } catch {
      return { results: [], offset, hasMore: false }
    }
  }

  /** Short-token LIKE fallback for searchSessions. Scans all FTS5-indexed
   *  columns (title, tags, files_touched, summary_text, intent_text) since a
   *  short query could match any of them, and trigram cannot tokenize tokens
   *  shorter than 3 characters.
   *
   *  Multi-token queries AND each token's per-column OR — every token must
   *  appear in some column, but tokens may live in different columns (e.g.
   *  `UI auth` could match a session whose title has UI and whose tags have
   *  auth). Substring-on-the-whole-query would lose those cross-column hits. */
  private searchSessionsFallback(
    rawQuery: string,
    projectId: string | null | undefined,
    offset: number,
    limit: number,
    options: SearchOptions | undefined,
  ): SessionSearchPage {
    const tokens = rawQuery.trim().split(/\s+/).filter(Boolean).slice(0, Database.MAX_FALLBACK_TOKENS)
    if (tokens.length === 0) return { results: [], offset, hasMore: false }
    const patterns = tokens.map(t => Database.likePattern(t))
    const tokenClause = tokens.map(() => `(
        s.title LIKE ? ESCAPE '\\'
        OR s.tags LIKE ? ESCAPE '\\'
        OR s.files_touched LIKE ? ESCAPE '\\'
        OR s.summary_text LIKE ? ESCAPE '\\'
        OR s.intent_text LIKE ? ESCAPE '\\'
      )`).join(' AND ')

    let sql = `
      SELECT
        s.id AS session_id,
        s.title AS session_title,
        s.project_id,
        p.display_name AS project_name,
        s.tags,
        s.files_touched,
        s.started_at,
        s.outcome_status
      FROM sessions s
      JOIN projects p ON p.id = s.project_id
      WHERE ${tokenClause}
        AND s.id ${Database.EXCLUDE_SUBAGENTS}
    `
    const params: (string | number | null)[] = []
    for (const p of patterns) {
      params.push(p, p, p, p, p)
    }

    if (projectId) {
      sql += ' AND s.project_id = ?'
      params.push(projectId)
    }
    if (options?.dateFrom) {
      sql += ' AND date(s.started_at) >= ?'
      params.push(options.dateFrom)
    }
    if (options?.dateTo) {
      sql += ' AND date(s.started_at) <= ?'
      params.push(options.dateTo)
    }

    sql += ' ORDER BY s.started_at DESC, s.rowid DESC LIMIT ? OFFSET ?'
    params.push(limit + 1, offset)

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<{
        session_id: string
        session_title: string | null
        project_id: string
        project_name: string
        tags: string | null
        files_touched: string | null
        started_at: string | null
        outcome_status: string | null
      }>
      const hasMore = rows.length > limit
      if (hasMore) rows.pop()
      const results = rows.map(r => ({
        sessionId: r.session_id,
        sessionTitle: r.session_title,
        projectId: r.project_id,
        projectName: r.project_name,
        tags: r.tags,
        filesTouched: r.files_touched,
        snippet: '',
        startedAt: r.started_at,
        outcomeStatus: Database.parseOutcomeStatus(r.outcome_status),
      }))
      return { results, offset, hasMore }
    } catch {
      return { results: [], offset, hasMore: false }
    }
  }

  // ── Session Files (Reverse Index) ──

  /** 反向查詢：某檔案出現在哪些 session（按時間倒序） */
  getFileHistory(filePath: string): FileHistoryEntry[] {
    const rows = this.db.prepare(`
      SELECT sf.session_id, s.title AS session_title, s.project_id, p.display_name AS project_name,
             sf.operation, sf.count, s.started_at
      FROM session_files sf
      JOIN sessions s ON s.id = sf.session_id
      JOIN projects p ON p.id = s.project_id
      WHERE sf.file_path = ?
        AND s.id ${Database.EXCLUDE_SUBAGENTS}
      ORDER BY s.started_at DESC
    `).all(filePath) as Array<{
      session_id: string
      session_title: string | null
      project_id: string
      project_name: string
      operation: FileOperation
      count: number
      started_at: string | null
    }>
    return rows.map(r => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      projectId: r.project_id,
      projectName: r.project_name,
      operation: r.operation,
      count: r.count,
      startedAt: r.started_at,
    }))
  }

  /** 正向查詢：某 session 操作了哪些檔案 */
  getSessionFiles(sessionId: string): SessionFile[] {
    const rows = this.db.prepare(`
      SELECT session_id, file_path, operation, count, first_seen_seq, last_seen_seq
      FROM session_files WHERE session_id = ?
      ORDER BY last_seen_seq DESC
    `).all(sessionId) as Array<{
      session_id: string
      file_path: string
      operation: string
      count: number
      first_seen_seq: number
      last_seen_seq: number
    }>
    return rows.map(r => ({
      sessionId: r.session_id,
      filePath: r.file_path,
      operation: r.operation as FileOperation,
      count: r.count,
      firstSeenSeq: r.first_seen_seq,
      lastSeenSeq: r.last_seen_seq,
    }))
  }

  // ── Memories ──

  saveMemory(input: MemoryInput): number {
    // 2026-10-14: IMMEDIATE, not the default DEFERRED. The daemon writes this
    // same file and holds the write lock for seconds while it re-indexes a
    // session. A deferred transaction would start with a SELECT in writeMemory,
    // and SQLite does not run the busy handler when a read transaction upgrades
    // to a write, so the save failed with SQLITE_BUSY in 0 ms and busy_timeout
    // never applied. Every branch writes anyway, so taking the write lock up
    // front costs nothing — and it is what actually closes the TOCTOU window
    // between looking a key up and replacing its row.
    return this.db.transaction(() => this.writeMemory(input).id).immediate()
  }

  /** Save a memory together with the topics of its text, so that another writer
   *  can never leave one save's topics on another save's text. `topicKeys` may be
   *  empty: replacing a keyed memory still has to clear the old text's topics.
   *
   *  Topics never cost the memory. If they cannot be written the memory is saved
   *  anyway, its previous topics stay, and the reason comes back as `topicError`. */
  saveMemoryWithTopics(input: MemoryInput, topicKeys: string[]): { id: number; topicError?: unknown } {
    let topicError: unknown
    const save = this.db.transaction(() => {
      const { id, projectId, written } = this.writeMemory(input)
      if (!written) return id
      try {
        // Each call is its own savepoint in here, so a failure undoes only that
        // call: a failed rebuild keeps the topics that were just written.
        this.saveMemoryTopics(id, projectId ?? '', topicKeys)
        if (projectId) this.rebuildKnowledgeMap(projectId)
      } catch (err) {
        topicError = err
      }
      return id
    })
    try {
      // IMMEDIATE for the reason given in saveMemory.
      return { id: save.immediate(), topicError }
    } catch (err) {
      // Some errors (disk full, I/O) make SQLite roll back the whole transaction,
      // memory included, and the commit then fails. If the topics brought that
      // on, save the memory without them.
      if (topicError === undefined) throw err
      return { id: this.saveMemory(input), topicError }
    }
  }

  /** The one place a memory row is written. Callers must already hold the write
   *  lock: this reads the existing row before replacing it. `written` is false
   *  when the save was refused, in which case the stored text did not change. */
  private writeMemory(input: MemoryInput): { id: number; projectId: string | null; written: boolean } {
    // Phase 4b: denormalize project_id.
    // Session-backed memories are ALWAYS derived from sessions.project_id — caller-
    // supplied projectId is ignored for session-backed rows to prevent forged scope
    // via a stale or orphaned sessions row (Phase 3 stale-denorm lesson). If the
    // session is missing, project_id falls back to NULL rather than trusting the
    // caller's claim.
    // Manual memories (no sessionId) use caller-supplied projectId directly, or
    // NULL when absent.
    let projectId: string | null
    if (input.sessionId) {
      const row = this.db.prepare(
        'SELECT project_id FROM sessions WHERE id = ?',
      ).get(input.sessionId) as { project_id: string } | undefined
      projectId = row?.project_id ?? null
    } else {
      projectId = input.projectId ?? null
    }

    const key = input.key ?? null
    const origin: MemoryOrigin = input.origin ?? 'explicit'

    // v0.4.1: key-based upsert — same (project_id, key) updates instead of inserting.
    if (key) {
      const existing = this.db.prepare(`
        SELECT id, origin FROM memories
        WHERE key = ? AND COALESCE(project_id, '') = COALESCE(?, '')
      `).get(key, projectId) as { id: number; origin: MemoryOrigin } | undefined

      if (existing) {
        // v0.7.3: extraction must not displace what the user wrote by hand.
        // Every other combination keeps last-writer-wins — including explicit
        // over agent-inferred, which is the user correcting the extractor and
        // promotes the row so later extractions cannot undo the correction.
        if (existing.origin === 'explicit' && origin === 'agent-inferred') {
          // Provenance is still additive: refusing the content change is no
          // reason to drop a session id this row did not have. Nothing else
          // moves — in particular not access_count or compression_level,
          // which the unguarded update below resets. Resetting them on a
          // write we just refused would distort decay ranking and re-run the
          // compression pipeline over content that never changed.
          this.db.prepare(`
            UPDATE memories
            SET session_id = COALESCE(session_id, ?),
                message_id = COALESCE(message_id, ?)
            WHERE id = ?
          `).run(input.sessionId, input.messageId, existing.id)
          return { id: existing.id, projectId, written: false }
        }

        this.db.prepare(`
          UPDATE memories
          SET content = ?, confidence = ?, type = ?, origin = ?,
              session_id = COALESCE(?, session_id),
              message_id = COALESCE(?, message_id),
              access_count = 0, last_accessed = NULL,
              compression_level = 0, compressed_at = NULL
          WHERE id = ?
        `).run(
          input.content,
          input.confidence ?? 0.8,
          input.type,
          origin,
          input.sessionId,
          input.messageId,
          existing.id,
        )
        return { id: existing.id, projectId, written: true }
      }
    }

    const info = this.db.prepare(`
      INSERT INTO memories (session_id, message_id, content, type, confidence, project_id, key, origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.sessionId,
      input.messageId,
      input.content,
      input.type,
      input.confidence ?? 0.8,
      projectId,
      key,
      origin,
    )
    return { id: Number(info.lastInsertRowid), projectId, written: true }
  }

  /** Every memory filed under exactly this key, in any project: the given
   *  project's first, then global, then the rest (newest first).
   *
   *  Deliberately not project-scoped, unlike queryMemories. SessionStart
   *  surfaces other projects' memories together with their keys, so a scoped
   *  lookup would refuse handles this service handed out itself. A key is only
   *  unique per project, hence a list.
   *
   *  A compressed memory comes back with its original text when that was kept.
   *  `compressed` means it was not (compressed before v28), so the content is
   *  only the stub the pipeline left.
   *
   *  original_content counts only while compression_level > 0. The v28 triggers
   *  clear it at level 0; checking here too means a leftover value could never
   *  be served in place of the current content. */
  getMemoriesByKey(key: string, projectId: string, limit: number): KeyedMemory[] {
    const rows = this.db.prepare(`
      SELECT id, session_id, message_id, content, type, confidence, key, created_at, project_id,
             compression_level, original_content
      FROM memories
      WHERE key = ?
      ORDER BY CASE WHEN project_id = ? THEN 0 WHEN project_id IS NULL THEN 1 ELSE 2 END,
               created_at DESC, id DESC
      LIMIT ?
    `).all(key, projectId, limit) as Array<MemoryRow & {
      project_id: string | null
      compression_level: number
      original_content: string | null
    }>
    return rows.map(r => {
      const original = r.compression_level > 0 ? r.original_content : null
      return {
        ...mapMemoryRow(r),
        content: original ?? r.content,
        projectId: r.project_id,
        compressed: r.compression_level > 0 && original === null,
      }
    })
  }

  queryMemories(query: string, limit: number, projectId?: string | null): Memory[] {
    const rawQuery = query
    const q = Database.fts5QuoteOrJoin(query)
    if (!q) return []
    try {
      const cappedLimit = Math.min(limit, 100)
      const rows = projectId
        ? this.db.prepare(`
            SELECT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
            FROM memories_fts
            JOIN memories m ON m.id = memories_fts.rowid
            LEFT JOIN sessions s ON m.session_id = s.id
            WHERE memories_fts MATCH ?
              AND (
                (m.session_id IS NOT NULL AND s.project_id = ?) OR
                (m.session_id IS NULL AND (m.project_id = ? OR m.project_id IS NULL))
              )
            ORDER BY (-rank) * sqrt(MAX(0.001, ${Database.EFFECTIVE_CONFIDENCE})) DESC, m.id DESC
            LIMIT ?
          `).all(q, projectId, projectId, cappedLimit)
        : this.db.prepare(`
            SELECT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
            FROM memories_fts
            JOIN memories m ON m.id = memories_fts.rowid
            WHERE memories_fts MATCH ?
            ORDER BY (-rank) * sqrt(MAX(0.001, ${Database.EFFECTIVE_CONFIDENCE})) DESC, m.id DESC
            LIMIT ?
          `).all(q, cappedLimit)
      const mapped = (rows as MemoryRow[]).map(mapMemoryRow)
      if (mapped.length === 0 && Database.hasShortToken(rawQuery)) {
        return this.queryMemoriesFallback(rawQuery, cappedLimit, projectId)
      }
      return mapped
    } catch (err) {
      // FTS5 errors echo the user-supplied query verbatim; scrub to avoid
      // log injection via control chars.
      console.warn('[memories] queryMemories error:', scrubErrorMessage(err))
      return []
    }
  }

  /** Short-token LIKE fallback for queryMemories. Trigram tokenizer cannot
   *  match queries shorter than 3 chars; LIKE scans content. EFFECTIVE_CONFIDENCE
   *  (confidence × decay) replaces FTS5 rank as the primary ordering.
   *
   *  Multi-token queries (e.g. mixed Latin acronyms + CJK like `UI 記憶`) AND
   *  each token's LIKE clause so a doc must contain every token somewhere.
   *  Substring-on-the-whole-query would silently lose `UI 元件設計優化記憶`
   *  for query `UI 記憶`. */
  private queryMemoriesFallback(
    rawQuery: string,
    limit: number,
    projectId: string | null | undefined,
  ): Memory[] {
    const tokens = rawQuery.trim().split(/\s+/).filter(Boolean).slice(0, Database.MAX_FALLBACK_TOKENS)
    if (tokens.length === 0) return []
    const patterns = tokens.map(t => Database.likePattern(t))
    const where = tokens.map(() => "m.content LIKE ? ESCAPE '\\'").join(' AND ')
    try {
      const rows = projectId
        ? this.db.prepare(`
            SELECT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
            FROM memories m
            LEFT JOIN sessions s ON m.session_id = s.id
            WHERE ${where}
              AND (
                (m.session_id IS NOT NULL AND s.project_id = ?) OR
                (m.session_id IS NULL AND (m.project_id = ? OR m.project_id IS NULL))
              )
            ORDER BY ${Database.EFFECTIVE_CONFIDENCE} DESC, m.created_at DESC, m.id DESC
            LIMIT ?
          `).all(...patterns, projectId, projectId, limit)
        : this.db.prepare(`
            SELECT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
            FROM memories m
            WHERE ${where}
            ORDER BY ${Database.EFFECTIVE_CONFIDENCE} DESC, m.created_at DESC, m.id DESC
            LIMIT ?
          `).all(...patterns, limit)
      return (rows as MemoryRow[]).map(mapMemoryRow)
    } catch (err) {
      console.warn('[memories] queryMemoriesFallback error:', scrubErrorMessage(err))
      return []
    }
  }

  /** SessionStart-tier retrieval that does NOT depend on memory content
   *  containing the project name (closes the keyword echo chamber: GitHub
   *  finding 2026-05-13, see memory #119). Three-tier selection:
   *
   *  1. Cold project-scoped (access_count=0 OR last_accessed IS NULL),
   *     excluding type='query' legacy noise — surfaces atomic knowledge
   *     that has never been injected before.
   *  2. Recent / high-confidence project-scoped fill — if cold pool is
   *     short, top up with confident project memories regardless of
   *     access history.
   *  3. Legacy keyword FTS fallback (if fallbackKeyword provided) — last
   *     resort to fill remaining slots, retains discoverability for
   *     small / new corpora.
   *
   *  Dedupes across tiers. Honors both session-backed and manual project
   *  scoping (mirrors queryMemories precedent). Caller (typically the
   *  SessionStart hook via /memory/startup) is responsible for token-budget
   *  truncation + emit-only touch — see applyRowBudget in token-budget.ts. */
  getStartupMemories(
    projectId: string,
    limit: number,
    fallbackKeyword?: string,
  ): Memory[] {
    const cappedLimit = Math.min(Math.max(limit, 1), 50)
    const collected: Memory[] = []
    const seen = new Set<number>()

    const pushUnique = (rows: Memory[]): void => {
      for (const row of rows) {
        if (collected.length >= cappedLimit) return
        if (!seen.has(row.id)) {
          seen.add(row.id)
          collected.push(row)
        }
      }
    }

    try {
      // Tier 0: topic-intersecting cross-project (v0.4.1 Phase 3)
      // Surfaces memories from OTHER projects that share knowledge_map topics
      // with the current project. Global (project_id IS NULL) included — deduped
      // against Tier 1/2 by pushUnique.
      //
      // Ordering: relevance band first, then least-recently-injected (NULL =
      // never injected sorts first in SQLite ASC), then confidence. Confidence
      // used to lead, which let a handful of confidence=1.0 memories hold the
      // three slots permanently. Rotation alone fixed the turnover but not the
      // pool — every project still drew from the same globally-ordered set,
      // because none of the keys was project-specific. The band is: it scores
      // each memory by the share of ITS topics that intersect THIS project.
      //
      // `injection_log` stays in the ORDER BY correlated subquery and must
      // never join into the pre-aggregate relation — that would multiply out
      // to topics x injections and silently corrupt the topic counts.
      const tier0Limit = Math.min(3, cappedLimit)
      const tier0Rows = this.db.prepare(`
        WITH pool AS (
          SELECT m.id, m.session_id, m.message_id, m.content, m.type,
                 m.confidence, m.key, m.created_at,
                 COUNT(mt.topic_key) * 1.0 / (
                   SELECT COUNT(*) FROM memory_topics mt2 WHERE mt2.memory_id = m.id
                 ) AS match_ratio
          FROM memories m
          JOIN memory_topics mt ON m.id = mt.memory_id
          JOIN knowledge_map km ON mt.topic_key = km.topic_key
          WHERE km.project_id = ?
            AND (m.project_id IS NULL OR m.project_id != ?)
            AND m.confidence >= 0.8
            AND m.type != 'query'
          GROUP BY m.id
        ), banded AS (
          SELECT *, ROW_NUMBER() OVER (ORDER BY match_ratio DESC, id DESC) AS relevance_rank
          FROM pool
        )
        SELECT id, session_id, message_id, content, type, confidence, key, created_at
        FROM banded
        ORDER BY CASE WHEN match_ratio >= ${Database.TIER0_RELEVANCE_RATIO}
                        OR relevance_rank <= ${Database.TIER0_RELEVANCE_MIN_POOL}
                      THEN 1 ELSE 0 END DESC,
                 (SELECT MAX(il.injected_at) FROM injection_log il
                  WHERE il.memory_id = banded.id) ASC,
                 confidence DESC,
                 created_at DESC,
                 id DESC
        LIMIT ?
      `).all(projectId, projectId, tier0Limit) as MemoryRow[]
      pushUnique(tier0Rows.map(mapMemoryRow))

      // Tier 1: cold project-scoped, exclude type='query' legacy noise
      if (collected.length < cappedLimit) {
        const tier1Limit = cappedLimit - collected.length
        const tier1Rows = this.db.prepare(`
          SELECT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
          FROM memories m
          LEFT JOIN sessions s ON m.session_id = s.id
          WHERE (m.access_count = 0 OR m.last_accessed IS NULL)
            AND m.type != 'query'
            AND (
              (m.session_id IS NOT NULL AND s.project_id = ?) OR
              (m.session_id IS NULL AND (m.project_id = ? OR m.project_id IS NULL))
            )
          ORDER BY m.created_at DESC
          LIMIT ?
        `).all(projectId, projectId, tier1Limit) as MemoryRow[]
        pushUnique(tier1Rows.map(mapMemoryRow))
      }

      // Tier 2: recent/high-confidence project-scoped fill
      if (collected.length < cappedLimit) {
        const needed = cappedLimit - collected.length
        const excludeIds = Array.from(seen)
        const excludeClause = excludeIds.length > 0
          ? `AND m.id NOT IN (${excludeIds.map(() => '?').join(',')})`
          : ''
        const tier2Rows = this.db.prepare(`
          SELECT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
          FROM memories m
          LEFT JOIN sessions s ON m.session_id = s.id
          WHERE (
              (m.session_id IS NOT NULL AND s.project_id = ?) OR
              (m.session_id IS NULL AND (m.project_id = ? OR m.project_id IS NULL))
            )
            ${excludeClause}
          ORDER BY ${Database.EFFECTIVE_CONFIDENCE} DESC, m.created_at DESC, m.id DESC
          LIMIT ?
        `).all(projectId, projectId, ...excludeIds, needed) as MemoryRow[]
        pushUnique(tier2Rows.map(mapMemoryRow))
      }

      // Tier 3: legacy FTS fallback for small/new corpora
      if (collected.length < cappedLimit && fallbackKeyword) {
        const fallbackRows = this.queryMemories(fallbackKeyword, cappedLimit, projectId)
        pushUnique(fallbackRows)
      }
    } catch (err) {
      console.warn('[memories] getStartupMemories error:', scrubErrorMessage(err))
    }

    return collected
  }

  /** Phase 4b: Increment access_count + stamp last_accessed for each id.
   *  Caller is responsible for dedup (use MemoryService.touch for that). Runs
   *  inside a transaction so partial failure does not leave half-applied state. */
  touchMemory(ids: number[]): void {
    if (ids.length === 0) return
    const stmt = this.db.prepare(`
      UPDATE memories
      SET access_count = access_count + 1,
          last_accessed = datetime('now')
      WHERE id = ?
    `)
    const run = this.db.transaction((memIds: number[]) => {
      for (const id of memIds) stmt.run(id)
    })
    run(ids)
  }

  /** Log which memories were surfaced, by source and optional session. */
  logInjection(entries: Array<{ memoryId: number; source: InjectionSource; sessionId?: string | null }>): void {
    if (entries.length === 0) return
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO injection_log (memory_id, session_id, source) VALUES (?, ?, ?)',
    )
    const run = this.db.transaction((rows: typeof entries) => {
      for (const e of rows) stmt.run(e.memoryId, e.sessionId ?? null, e.source)
    })
    run(entries)
  }

  /** Topic lookup ranked by relevance, for mid-conversation recall (L1).
   *
   *  getMemoriesByTopics orders by confidence alone, which is right for the
   *  SessionStart tiers (they choose *what is worth knowing*) but wrong here
   *  (this must choose *what relates to this prompt*). Ordering by confidence
   *  against prompt-derived topics returns the highest-confidence memories in
   *  the project regardless of subject — measured against real data, asking
   *  about mktemp surfaced memories about naming policy and a cleanup backlog.
   *
   *  Two corrections, both driven by the observed topic distribution (742
   *  memories: `when` appears in 302 of them, `only` 166, `before` 136 — the
   *  head of the distribution is function words, while 56% of topics appear in
   *  exactly one memory):
   *
   *  1. Topics common enough to carry no signal are dropped outright. The
   *     threshold is a share of the corpus, not a constant, so it holds as the
   *     database grows; 5% sits between the function words above and genuine
   *     recurring subjects.
   *  2. Surviving matches are weighted by inverse document frequency, so a
   *     memory matching one rare topic outranks one matching three common ones.
   *     The weight is then divided by the square root of the memory's own topic
   *     count: a long memory carries more topics and would otherwise accumulate
   *     a higher score for every query regardless of subject — the same
   *     length bias that makes long memories dominate startup selection (#76).
   *
   *  A prompt whose topics are all filtered out returns nothing — silence is
   *  the correct answer for "no specific subject", and injecting an unrelated
   *  memory costs context permanently (anthropics/claude-code#40216). */
  getMemoriesByTopicRelevance(projectId: string, topicKeys: string[], limit: number): Memory[] {
    if (topicKeys.length === 0) return []
    const cappedLimit = Math.min(limit, 50)
    const placeholders = topicKeys.map(() => '?').join(',')
    const rows = this.db.prepare(`
      WITH scoped AS (
        SELECT m2.id
        FROM memories m2
        LEFT JOIN sessions s2 ON s2.id = m2.session_id
        WHERE COALESCE(s2.project_id, m2.project_id) = ?
          AND (s2.id IS NULL OR s2.id ${Database.EXCLUDE_SUBAGENTS})
      ),
      df AS (
        SELECT mt.topic_key, COUNT(DISTINCT mt.memory_id) AS n
        FROM memory_topics mt
        JOIN scoped ON scoped.id = mt.memory_id
        WHERE mt.topic_key IN (${placeholders})
        GROUP BY mt.topic_key
        HAVING n <= MAX(
          ${Database.PROMPT_TOPIC_MIN_FLOOR},
          (SELECT COUNT(*) FROM scoped) * ${Database.PROMPT_TOPIC_MAX_SHARE}
        )
      )
      SELECT m.id, m.session_id, m.message_id, m.content, m.type,
             m.confidence, m.key, m.created_at,
             SUM(1.0 / df.n)
               / SQRT(MAX(1, (SELECT COUNT(*) FROM memory_topics x WHERE x.memory_id = m.id)))
               AS relevance
      FROM memory_topics mt
      JOIN df ON df.topic_key = mt.topic_key
      JOIN memories m ON m.id = mt.memory_id
      LEFT JOIN sessions s ON s.id = m.session_id
      WHERE COALESCE(s.project_id, m.project_id) = ?
        AND (s.id IS NULL OR s.id ${Database.EXCLUDE_SUBAGENTS})
      GROUP BY m.id
      ORDER BY relevance DESC, ${Database.EFFECTIVE_CONFIDENCE} DESC, m.id DESC
      LIMIT ?
    `).all(projectId, ...topicKeys, projectId, cappedLimit) as MemoryRow[]
    return rows.map(mapMemoryRow)
  }

  /** What a session has already been given, for mid-conversation recall (L1).
   *
   *  Returns every memory id already surfaced in this session (any source) plus
   *  how many prompt-triggered memories it has been given. Both are needed because
   *  additionalContext accumulates rather than being request-scoped
   *  (anthropics/claude-code#40216): a repeat costs permanent context weight for
   *  zero new information, and an unbounded session would pile up indefinitely.
   *
   *  One query rather than two — a session's log is at most a few dozen rows and
   *  idx_injection_log_session covers it. */
  getSessionInjectionState(sessionId: string): { injectedIds: number[]; promptMemories: number } {
    const rows = this.db.prepare(
      'SELECT memory_id, source FROM injection_log WHERE session_id = ?',
    ).all(sessionId) as Array<{ memory_id: number; source: string }>
    const injectedIds: number[] = []
    let promptMemories = 0
    for (const r of rows) {
      injectedIds.push(r.memory_id)
      // Counted per memory, matching what the table stores — the caller's
      // ceiling is expressed in memories for the same reason.
      if (r.source === 'prompt') promptMemories++
    }
    return { injectedIds, promptMemories }
  }

  /** Phase 4b: Delete a memory by id. memories_ad trigger syncs memories_fts.
   *  With `expected`, only if the row still holds what the caller read. */
  deleteMemory(id: number, expected?: MemorySnapshot): boolean {
    const info = this.db.prepare(`
      DELETE FROM memories
      WHERE id = ? ${expected ? STILL_AS_READ : ''}
    `).run(id, ...(expected ? snapshotParams(expected) : []))
    return info.changes > 0
  }

  /** Phase 4b: Update memory content and stamp compression metadata atomically.
   *  memories_au trigger syncs memories_fts, and the v28 triggers keep the
   *  original text. Used by the compression pipeline.
   *
   *  With `expected`, only if the row still holds what the caller read. Returns
   *  false when nothing was updated. */
  updateMemoryContent(
    id: number,
    content: string,
    level: number,
    compressedAt: string,
    expected?: MemorySnapshot,
  ): boolean {
    const info = this.db.prepare(`
      UPDATE memories
      SET content = ?, compression_level = ?, compressed_at = ?
      WHERE id = ? ${expected ? STILL_AS_READ : ''}
    `).run(content, level, compressedAt, id, ...(expected ? snapshotParams(expected) : []))
    return info.changes > 0
  }

  getMemoriesBySessionId(sessionId: string): Memory[] {
    const rows = this.db.prepare(`
      SELECT id, session_id, message_id, content, type, confidence, key, created_at
      FROM memories
      WHERE session_id = ?
      ORDER BY id ASC
    `).all(sessionId) as MemoryRow[]
    return rows.map(mapMemoryRow)
  }

  getMemoryCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }
    return row.c
  }

  /** Phase 4d lint: memories whose session_id references a session row that no
   *  longer exists (user scrubbed ~/.claude/projects, or pre-index race). Manual
   *  memories (session_id IS NULL) are not orphan candidates by definition. */
  getOrphanMemoryIds(limit = 1000): Array<{ memoryId: number; sessionId: string }> {
    // Capped — a bulk wipe of ~/.claude could otherwise return tens of thousands
    // of rows into one JSON response, blocking the event loop on serialisation.
    const rows = this.db.prepare(`
      SELECT m.id AS memory_id, m.session_id
      FROM memories m
      WHERE m.session_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = m.session_id)
      ORDER BY m.id ASC
      LIMIT ?
    `).all(limit) as Array<{ memory_id: number; session_id: string }>
    return rows.map(r => ({ memoryId: r.memory_id, sessionId: r.session_id }))
  }

  /** Phase 4d lint: memories that have fully decayed — effective confidence under
   *  threshold AND never accessed AND older than `ageDays`. Strict `>` on age so
   *  callers can use 90 as "more than 90 days" without fencepost ambiguity. */
  getStaleMemoryIds(opts: { effectiveConfidence: number; ageDays: number }): Array<{
    memoryId: number
    ageDays: number
    effectiveConfidence: number
  }> {
    const rows = this.db.prepare(`
      SELECT memory_id, age_days, effective_confidence
      FROM (
        SELECT
          m.id AS memory_id,
          m.access_count,
          (julianday('now') - julianday(COALESCE(m.last_accessed, m.created_at))) AS age_days,
          ${Database.EFFECTIVE_CONFIDENCE} AS effective_confidence
        FROM memories m
      )
      WHERE access_count = 0 AND age_days > ? AND effective_confidence < ?
      ORDER BY memory_id ASC
    `).all(opts.ageDays, opts.effectiveConfidence) as Array<{
      memory_id: number; age_days: number; effective_confidence: number
    }>
    return rows.map(r => ({
      memoryId: r.memory_id,
      ageDays: r.age_days,
      effectiveConfidence: r.effective_confidence,
    }))
  }

  /** Phase 4d: fetch a batch of memories with everything the compression pipeline
   *  needs to plan a transition — current level / access / age / effective confidence
   *  plus whether the owning session row still exists.
   *
   *  LEFT JOIN sessions so manual memories, and session-backed memories whose
   *  session row was deleted (manual scrub of ~/.claude), still surface. */
  getCompressionCandidates(limit: number): CompressionCandidate[] {
    // Only return rows that match at least one level's transition gates — ORDER
    // BY id ASC + LIMIT would otherwise stall on the first `batchSize` of rows
    // whose access_count permanently disqualifies them (e.g. high-access L0
    // that can never reach L1), starving truly eligible rows further back.
    //
    // `session_exists = 1` is surfaced so the pipeline can block auto-delete
    // of orphaned rows (sessionId points at a session that was scrubbed) —
    // deleting an orphan is irreversible data loss since the source JSONL is
    // already gone.
    const rows = this.db.prepare(`
      SELECT id, session_id, content, compression_level, access_count,
             age_days, effective_confidence, session_exists
      FROM (
        SELECT
          m.id, m.session_id, m.content, m.compression_level, m.access_count,
          (julianday('now') - julianday(COALESCE(m.last_accessed, m.created_at))) AS age_days,
          ${Database.EFFECTIVE_CONFIDENCE} AS effective_confidence,
          CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS session_exists
        FROM memories m
        LEFT JOIN sessions s ON m.session_id = s.id
      )
      WHERE
        (compression_level = 0 AND age_days >= ${GATE.L1_AGE_DAYS} AND access_count < ${GATE.L1_ACCESS_MAX}
            AND effective_confidence < ${GATE.L1_EFFECTIVE_CONFIDENCE_MAX})
        OR (compression_level = 1 AND age_days >= ${GATE.L2_AGE_DAYS} AND access_count < ${GATE.L2_ACCESS_MAX})
        OR (compression_level = 2 AND age_days >= ${GATE.DELETE_AGE_DAYS} AND session_id IS NOT NULL
            AND session_exists = 1 AND access_count = 0)
      ORDER BY id ASC
      LIMIT ?
    `).all(limit) as CompressionCandidateRow[]
    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      content: r.content,
      compressionLevel: r.compression_level,
      accessCount: r.access_count,
      ageDays: r.age_days,
      effectiveConfidence: r.effective_confidence ?? 0,
      sessionExists: r.session_exists === 1,
    }))
  }

  // ── Knowledge Map / Topics (Phase 3a) ──

  saveSessionTopics(sessionId: string, projectId: string, topicKeys: string[]): void {
    const run = this.db.transaction((keys: string[]) => {
      this.db.prepare('DELETE FROM session_topics WHERE session_id = ?').run(sessionId)
      if (keys.length === 0) return
      const stmt = this.db.prepare(
        'INSERT INTO session_topics (session_id, topic_key, project_id) VALUES (?, ?, ?)',
      )
      for (const k of keys) stmt.run(sessionId, k, projectId)
    })
    run(topicKeys)
  }

  saveMemoryTopics(memoryId: number, projectId: string, topicKeys: string[]): void {
    const run = this.db.transaction((keys: string[]) => {
      this.db.prepare('DELETE FROM memory_topics WHERE memory_id = ?').run(memoryId)
      if (keys.length === 0) return
      const stmt = this.db.prepare(
        'INSERT INTO memory_topics (memory_id, topic_key, project_id) VALUES (?, ?, ?)',
      )
      for (const k of keys) stmt.run(memoryId, k, projectId)
    })
    run(topicKeys)
  }

  cleanOrphanedMemoryTopics(): number {
    return this.db.prepare(
      'DELETE FROM memory_topics WHERE memory_id NOT IN (SELECT id FROM memories)',
    ).run().changes
  }

  backfillMemoryTopics(extractTopics: (content: string) => string[]): number {
    const rows = this.db.prepare(`
      SELECT m.id, m.content, m.session_id, m.project_id
      FROM memories m
      WHERE m.id NOT IN (SELECT DISTINCT memory_id FROM memory_topics)
    `).all() as Array<{ id: number; content: string; session_id: string | null; project_id: string | null }>

    const sessStmt = this.db.prepare('SELECT project_id FROM sessions WHERE id = ?')
    let count = 0

    const run = this.db.transaction(() => {
      for (const row of rows) {
        const topics = extractTopics(row.content)
        if (topics.length === 0) continue

        let projectId: string
        if (row.session_id) {
          const sess = sessStmt.get(row.session_id) as { project_id: string } | undefined
          projectId = sess?.project_id ?? row.project_id ?? ''
        } else {
          projectId = row.project_id ?? ''
        }

        this.saveMemoryTopics(row.id, projectId, topics)
        count++
      }
    })
    run()

    return count
  }

  /** #80 — recompute memory_topics for EVERY memory, including ones that
      already have rows. backfillMemoryTopics() filters on
      `NOT IN memory_topics`, so once the corpus is fully backfilled it
      processes nothing — which makes it useless as a migration path when the
      extractor itself changes. Without this, the query side emits segmented
      words while the index still holds the old clause fragments, and recall
      stays at zero (the failure mode #80 Risk 1 warns about). */
  rebuildMemoryTopics(
    extractTopics: (content: string) => string[],
    opts: { dryRun?: boolean } = {},
  ): { scanned: number; changed: number; topicsBefore: number; topicsAfter: number } {
    const rows = this.db.prepare(`
      SELECT m.id, m.content, m.session_id, m.project_id
      FROM memories m
    `).all() as Array<{ id: number; content: string; session_id: string | null; project_id: string | null }>

    const sessStmt = this.db.prepare('SELECT project_id FROM sessions WHERE id = ?')
    const existingStmt = this.db.prepare(
      'SELECT topic_key FROM memory_topics WHERE memory_id = ? ORDER BY topic_key',
    )
    const countTopics = () =>
      (this.db.prepare('SELECT COUNT(*) AS c FROM memory_topics').get() as { c: number }).c

    const topicsBefore = countTopics()
    let changed = 0
    // Tracks the net row delta so a dry run can report the real projected
    // total. Returning topicsBefore unchanged would print "40478 → 40478"
    // next to "521 changed", which reads as a no-op.
    let rowDelta = 0
    const pending: Array<{ id: number; projectId: string; topics: string[] }> = []

    for (const row of rows) {
      // Deduped because memory_topics is PRIMARY KEY (memory_id, topic_key):
      // a repeated key would abort saveMemoryTopics on a UNIQUE violation, and
      // would make the dry-run projection report a total that can never happen.
      const next = [...new Set(extractTopics(row.content))].sort()
      const existing = (existingStmt.all(row.id) as Array<{ topic_key: string }>).map(r => r.topic_key)
      if (existing.length === next.length && existing.every((t, i) => t === next[i])) continue

      let projectId: string
      if (row.session_id) {
        const sess = sessStmt.get(row.session_id) as { project_id: string } | undefined
        projectId = sess?.project_id ?? row.project_id ?? ''
      } else {
        projectId = row.project_id ?? ''
      }

      changed++
      // saveMemoryTopics deletes then reinserts, so this memory's row count
      // becomes exactly next.length.
      rowDelta += next.length - existing.length
      pending.push({ id: row.id, projectId, topics: next })
    }

    if (opts.dryRun) {
      return { scanned: rows.length, changed, topicsBefore, topicsAfter: topicsBefore + rowDelta }
    }

    const run = this.db.transaction(() => {
      for (const p of pending) this.saveMemoryTopics(p.id, p.projectId, p.topics)
    })
    run()

    return { scanned: rows.length, changed, topicsBefore, topicsAfter: countTopics() }
  }

  /** Full rebuild of knowledge_map for a project. Uses LEFT JOIN for the
      memory_topics branch so session-less memories (e.g. recall_save) are included
      — their project_id comes from the denormalized column on memories. */
  /** Rebuild query for one project's knowledge_map; both `?` bind the project id.
   *  Public so tests can EXPLAIN it.
   *
   *  The memory half's filter, COALESCE(s.project_id, m.project_id), can't use an
   *  index, so it must run over the small table: walk memories, then look topics up
   *  by memory_id (memory_topics' primary key). CROSS JOIN pins that order; left to
   *  itself the planner scanned all of memory_topics once per project, and the
   *  indexer rebuilds every project per batch (~4 s at 177k rows, 2026-11-28). */
  static readonly REBUILD_KNOWLEDGE_MAP_SQL = `
        INSERT INTO knowledge_map (topic_key, project_id, mention_count, last_touched)
        SELECT topic_key, project_id, COUNT(*) AS mention_count, MAX(touched_at) AS last_touched
        FROM (
          SELECT st.topic_key, s.project_id,
                 COALESCE(s.ended_at, s.started_at, datetime('now')) AS touched_at
          FROM session_topics st
          JOIN sessions s ON s.id = st.session_id
          WHERE s.project_id = ?
            AND s.id ${Database.EXCLUDE_SUBAGENTS}
          UNION ALL
          SELECT mt.topic_key, COALESCE(s.project_id, m.project_id) AS project_id,
                 COALESCE(m.created_at, datetime('now')) AS touched_at
          FROM memories m
          LEFT JOIN sessions s ON s.id = m.session_id
          CROSS JOIN memory_topics mt ON mt.memory_id = m.id
          WHERE COALESCE(s.project_id, m.project_id) = ?
            AND (s.id IS NULL OR s.id ${Database.EXCLUDE_SUBAGENTS})
        )
        GROUP BY topic_key, project_id
      `

  rebuildKnowledgeMap(projectId: string): void {
    const run = this.db.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_map WHERE project_id = ?').run(projectId)
      this.db.prepare(Database.REBUILD_KNOWLEDGE_MAP_SQL).run(projectId, projectId)
    })
    run()
  }

  getMemoriesByTopics(projectId: string, topicKeys: string[], limit: number): Memory[] {
    if (topicKeys.length === 0) return []
    const cappedLimit = Math.min(limit, 100)
    const placeholders = topicKeys.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT DISTINCT m.id, m.session_id, m.message_id, m.content, m.type, m.confidence, m.key, m.created_at
      FROM memory_topics mt
      JOIN memories m ON m.id = mt.memory_id
      LEFT JOIN sessions s ON s.id = m.session_id
      WHERE COALESCE(s.project_id, m.project_id) = ?
        AND (s.id IS NULL OR s.id ${Database.EXCLUDE_SUBAGENTS})
        AND mt.topic_key IN (${placeholders})
      ORDER BY ${Database.EFFECTIVE_CONFIDENCE} DESC, m.id DESC
      LIMIT ?
    `).all(projectId, ...topicKeys, cappedLimit) as MemoryRow[]
    return rows.map(mapMemoryRow)
  }

  getTopicCount(projectId?: string): number {
    const row = projectId
      ? this.db.prepare('SELECT COUNT(*) AS c FROM knowledge_map WHERE project_id = ?').get(projectId) as { c: number }
      : this.db.prepare('SELECT COUNT(*) AS c FROM knowledge_map').get() as { c: number }
    return row.c
  }

  getSessionTopicKeys(sessionId: string): string[] {
    const rows = this.db.prepare(
      'SELECT topic_key FROM session_topics WHERE session_id = ? ORDER BY topic_key',
    ).all(sessionId) as Array<{ topic_key: string }>
    return rows.map(r => r.topic_key)
  }

  getTopic(topicKey: string, projectId: string): Topic | null {
    const row = this.db.prepare(`
      SELECT topic_key, project_id, mention_count, last_touched
      FROM knowledge_map
      WHERE topic_key = ? AND project_id = ?
    `).get(topicKey, projectId) as TopicRow | undefined
    return row ? mapTopicRow(row) : null
  }

}
