# ccRecall — AI Memory Service for Claude Code

> ccRewind 的姐妹作。ccRewind 做「考古」（事後看 session 發生了什麼），ccRecall 做「記憶」（讓 AI 在未來 session 中自動記住過去的經驗）。

## 定位

本地背景服務，讀取 Claude Code 對話歷史，讓 AI 在未來 session 中按需記憶——不全部載入，只注入最相關的片段（SessionStart 預設上限 400 tokens）。

核心模組從 ccRewind 抽取（parser, scanner, summarizer, database, indexer），新增記憶層、HTTP API、元認知索引。

## 指令

- dev: `pnpm dev`
- build: `pnpm build`
- test: `pnpm vitest run`
- lint: `pnpm eslint . --fix`
- start: `pnpm start`

## 技術約束

- Runtime: Node.js + TypeScript
- DB: better-sqlite3 + FTS5（同步 API，零外部依賴）
- HTTP: 輕量 HTTP server（localhost only）
- 摘要引擎: 規則式（零 API 成本），不依賴 LLM
- 對 `~/.claude/` 唯讀——絕對不修改其中任何檔案。唯一例外：使用者自己執行 `ccmem install-hooks`／`uninstall-hooks` 時，會改 `settings.json` 裡的 hook 條目，並先備份原檔
- JSONL parser 採寬容模式：未知結構保留 raw JSON，不中斷解析
- 不用 Docker、不用 Electron、不用向量資料庫

## 架構

三條讀取路徑 + 一條寫入路徑，共用同一個 SQLite 檔（MCP 走 WAL 直接開檔，不經 HTTP）。

```
讀（注入）
  SessionStart hook      ──HTTP──→ /memory/startup  ┐
  UserPromptSubmit hook  ──HTTP──→ /memory/prompt   ├─→ ccRecall daemon :7749 ─┐
  MCP recall_query/context ─────── WAL 直接開檔 ─────────────────────────────┐ │
                                                                            ↓ ↓
寫（產生記憶）                                            SQLite + FTS5 ├── memories
  終端機 ccdm ──────────────────────────┐                               ├── memory_topics
  Orca chat SessionEnd → backfill --hook┴→ claude -p → MCP recall_save →├── knowledge_map
  手動 recall_save ────────────────────────────────→                    ├── injection_log
索引（唯讀來源）                                                        └── sessions/message_uuids
  ~/.claude/**/*.jsonl → watcher → scanner → parser → summarizer → indexer ↑
```

⚠️ **摘要引擎（summarizer）是規則式零成本，但記憶抽取（extraction）走 LLM**（`claude -p`，
模型與 effort 見 `scripts/post-session-extract.sh` 和 `scripts/backfill-extract.sh`）。終端機
session 由 `ccrecall-extract`（zsh alias `ccdm`）收尾時抽取。SessionEnd hook 除了標記結束，
也會把 Orca chat 交給 `scripts/backfill-extract.sh --hook` 在背景抽取。

## 測試誠信

- 測試紅了先修程式，禁止為通過測試而改斷言
- 先寫測試、後寫實作
- 測試不碰生產資料：使用 mkdtemp 隔離，不操作真實 `~/.claude/`

## 相關專案

- ccRewind: `/Users/tznthou/Documents/ccRwind/`（考古 GUI，核心模組來源）

## 參考文件（需要時再讀）

- 架構設計: `docs/research/ccrewind-memory-service-architecture.md`
- 元認知設計: `docs/research/ai-long-term-memory-design.md`

以下不進版控，只有主 checkout 有，clone 或 worktree 裡看不到：

- AI 記憶全景: `.claude/pi-research/ai-memory-systems-landscape.md`
- Obsidian 記憶研究: `.claude/pi-research/obsidian-ai-deep-memory.md`
- Hooks 注入可行性: `.claude/pi-research/hooks-context-injection-feasibility.md`
- LLM Wiki 範式分析: `.claude/pi-research/llm-wiki-karpathy-analysis.md`

## 核心模組（源自 ccRewind，抽取已完成）

六個模組全部就位，`src/core/` 是唯一權威版本；不要回頭去 ccRewind 找。

| 模組 | 現在的位置 | 測試 |
|------|-----------|------|
| types | `src/core/types.ts` | — |
| parser | `src/core/parser.ts` | `tests/parser.test.ts` |
| scanner | `src/core/scanner.ts` | `tests/scanner.test.ts` |
| summarizer | `src/core/summarizer.ts` | `tests/summarizer.test.ts` |
| database | `src/core/database.ts` | `tests/database.test.ts` |
| indexer | `src/core/indexer.ts` | `tests/indexer.test.ts` |
