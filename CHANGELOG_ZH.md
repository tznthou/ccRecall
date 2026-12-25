# 變更記錄

ccRecall 的重要版本變更記錄在這裡。

格式大致依循 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)；版號遵循 [Semantic Versioning](https://semver.org/lang/zh-TW/)（`1.0` 前屬 pre-stable，破壞性變更會記錄，但 minor 號偏向迭代計數而非嚴格 SemVer major）。

[English](CHANGELOG.md)

---

## [0.12.0] — 2026-12-13

### 新增

- **用 `CCRECALL_PERMISSION_MODE` 決定 session 用哪個權限模式開。** 以前
  `ccrecall-extract` 一律用 `--dangerously-skip-permissions` 開互動 session，想透過它用
  auto mode 或其他模式都沒辦法。現在在 shell 設定檔裡把這個變數 export 成 `default`、
  `acceptEdits`、`plan`、`auto`、`dontAsk` 或 `bypassPermissions`，session 就會帶著
  `--permission-mode` 開在那個模式。沒設的話一切照舊。設了不是模式的值，不會原樣交給
  Claude Code：session 照舊用 `--dangerously-skip-permissions` 開，並印出警告（警告裡不
  會出現你設的值）。這樣打錯字什麼都不會變，不會突然冒出一堆權限確認。不管你選哪個模式，
  抽取那一段都維持自己的受限權限。shell 是在啟動時載入 wrapper 的，要開新的終端機才會生
  效。（#156）

### 修正

- **已經 trusted 的工作區，不會再跳「workspace is not trusted」警告。** 原本的檢查只在
  `~/.claude.json` 裡找目前這個資料夾。但 Claude Code 的 trust 會涵蓋子資料夾：放在
  trusted 資料夾底下的專案，永遠不會跳出自己的 trust 確認，它自己那筆紀錄就一直是
  `false`。結果在這種專案裡，每次執行都會看到警告，叫你去接受一個根本不會出現的確認。現
  在只要任何一層父資料夾是 trusted 就算數；資料夾裡沒有 `.claude/settings.json` 也不會警
  告，因為就算沒被 trust，那裡也沒有設定會被忽略。讀不到 `~/.claude.json` 時什麼都不印。
  要開新的終端機才會生效。（#155）
- **有 session 在跑的時候，daemon 不會再卡住好幾秒。** 任何一份 transcript 有變動，
  indexer 都會把所有 project 的 topic 對照表重建一次。重建裡有一條查詢，每處理一個
  project，就把整張記憶 topic 表從頭讀一遍。所以只要有 session 在寫，daemon 的 CPU 就
  幾乎滿載，每個請求都要等這一輪做完才有回應。prompt hook 最多只等 300 ms，剛好在這時候
  送出的 prompt 就拿不到記憶，也看不到任何原因。現在這條查詢只讀需要的那些記憶，產出的
  對照表跟原本完全一樣：在維護者的資料庫上（17.7 萬筆 topic、115 個 project），新舊查詢
  重建出來的結果逐位元相同，indexer 跑一輪從約 3.9 秒降到約 1.1 秒。剩下的一秒多半花在
  重建沒有變動的 project 上（#159）。（#158）

### 升級清單

- 更新：`npm install -g @tznthou/ccrecall`。
- **重啟 daemon**，indexer 的修正才會生效：macOS 跑 `ccmem install-daemon`，其他系統用
  你原本啟動 daemon 的方式重啟。重啟之前，它會一直跑舊的查詢。（#158）
- **方便的時候重開 Claude Code session。** `recall_save` 也會在 MCP server 裡重建同一張
  topic 對照表，而 MCP server 是每個 session 各自啟動的，所以升級前就開著的 session 仍然
  用舊的查詢。寫出來的對照表一樣，只是重建得比較慢。（#158）
- **開新的終端機**，wrapper 的改動才會生效：shell 是在啟動時載入 wrapper 的。（#155、
  #156）
- `CCRECALL_PERMISSION_MODE` 要自己設了才有作用；不設的話 session 照舊開。（#156）
- 這版沒有 migration，也沒有要跑一次的指令。
- **從 0.10.x 或更早的版本升上來？** 先照下面 0.11.0 的說明做：離開 Node.js 20；用
  Node.js 24 的話，升級前先裝好編譯工具，因為在 24 上安裝會現場編譯資料庫模組。

## [0.11.0] — 2026-10-26

### 安全

- **支援 Node.js 24，拿掉已經停止維護的 Node.js 20。** 原本宣告的範圍是
  `>=20.0.0 <23.0.0`，也就是 20 和 22。Node.js 20 在 2026-04-30 停止維護，之後不再有
  安全更新，卻還留在這個範圍和 CI 裡；Node.js 24 的安全更新會持續到 2028 年 4 月，反而
  不在範圍內，為了這些安全更新升上去，就落到 ccRecall 宣告的支援範圍之外。現在的範圍是
  `^22.0.0 || ^24.22.0`：兩條都是還有安全更新的 LTS，也是 CI 會測的兩個版本，各自測最新的
  patch。24 從 24.22.0 起算，因為 24.19.0 到 24.21.x 有個 Node.js 本身的退化：better-sqlite3
  的 statement 被垃圾回收時，整個程序會中止
  （[nodejs/node#65446](https://github.com/nodejs/node/issues/65446)），24.22.0 修好了。
  正在用這幾版的話，請升到最新的 24.x。Node.js 26 會在 2026-10-28 成為 LTS，等 CI 跑過再
  加進來。

  升級 Node.js 的主版本之後，先跑 `npm rebuild -g`，再跑 `ccmem install-daemon`（限
  macOS；其他系統用你原本啟動 daemon 的方式重啟）。前者讓 ccRecall 的原生資料庫模組照新版
  Node 重新編譯，後者讓 daemon 用新版重啟。沒有重編的話，daemon 和 MCP server 都載不進
  這個模組，會悄悄停掉：記憶不再注入，每場 session 結束時的抽取也會跳過。維護者自己為了
  資安升到 Node.js 24 之後，daemon 就這樣停了兩天。

  這版沒有 migration，daemon、MCP server、hooks 和 wrapper 都沒有改，都不用重啟；只是
  daemon 重啟之前，回報的仍是它啟動時的版號。

## [0.10.1] — 2026-10-19

### 修正

- **skill 本文不再把對話擠出抽取範圍。** 載入 skill 時，不論是打 slash command 還是
  Claude 自己呼叫 Skill tool，Claude Code 都會把整份 skill 檔寫進 transcript，標成
  `isMeta`，抽取卻把它當成你說的話。佔多少要看一場載入了幾個 skill：維護者 10/14 到
  10/19 的 29 次抽取裡，這些本文佔了 transcript 的 20–86%，中位數 48%；
  維護者有一場四小時的 session，單一份 290 KB 的 skill 本文就佔掉抽取能讀的 200 KB 的
  96%，模型只看到對話的前 4%，存下的設定其實當天稍晚就試過又撤回了。
  現在標了 `isMeta` 的紀錄不再送進抽取，Claude Code 其他同樣標記的通知也一樣：
  本機指令的 caveat、圖片尺寸、分類器和用量上限的通知。你在 slash command 後面打的內容
  另外記成一筆，照樣會讀；別的 Claude session 傳來的訊息也被標成 `isMeta`，同樣照讀。
  `ccmem-backfill` 用的是同一個 filter。

  wrapper 是開 shell 時 source 進來的，要重開終端機或重新 source 才會生效。daemon 和
  MCP server 都沒有改，不用重啟；只是 daemon 重啟之前，回報的仍是它啟動時的版號。

  如果你的 session 會載入 skill，每次抽取送出的文字就會變少：用 `ANTHROPIC_API_KEY`
  付費的，每次花費會降低；用訂閱方案的，額度用得比較少。實際少多少，我們沒有量。

  升級前已經抽取過的 session，記憶維持原樣。想用新的 filter 重讀某一場，可以趁 transcript
  還在的時候跑 `ccmem-backfill --force <session-id>`（Claude Code 預設 30 天後刪除
  transcript），不過存下的記憶可能跟那場原有的重複。以維護者近 30 天的 transcript 來說，
  183 場裡有 8 場超過抽取讀得到的 200 KB；換成新的 filter 之後，一場都沒有。

## [0.10.0] — 2026-10-16

### 新增

- **用 `CCRECALL_EXTRACT_EFFORT` 決定抽取跑在哪個 effort，開始訊息也會寫出來。** 可選
  `low`、`medium`、`high`、`xhigh`、`max`，預設 `high`。在 shell 設定檔裡 export 就好，
  `ccmem-backfill` 是另外啟動的程序，同樣讀這個變數。抽取開始時會印出
  `🧠 ccRecall: extracting memories from session (effort high)...`，`ccmem-backfill` 的
  標題列也會寫出等級。設了清單以外的值，不會原樣交給 Claude Code（它收到什麼值都照單全
  收，不會報錯），而是照 `high` 跑，並印出警告。Claude Code 本身也接受的 `auto` 同樣不收：
  在 Claude Code 2.1.300 上，它每一次都讓 Sonnet 5.5 跑在 `high`，而不是文件說的模型預設。
  互動 session 的 effort 不受影響。

  如果你是用 `ANTHROPIC_API_KEY` 付費，每次抽取都有 `CCRECALL_EXTRACT_MAX_BUDGET_USD`
  這道費用上限（預設 `0.50` 美元）。我們拿兩場 session 量測，`max` 跑四次，每次折合 API
  價格 0.64–0.97 美元；`high` 照出貨設定跑的兩次是 0.21 和 0.39 美元。所以要選 `max`，
  請一併調高上限。`xhigh` 沒有量過。

### 修正

- **就算 shell 設了高 effort，抽取也只要幾十秒。** `CLAUDE_CODE_EFFORT_LEVEL` 的優先序
  高於 `--effort` 和所有 `effortLevel` 設定，抽取又會繼承 shell 的環境變數，所以為互動
  session export `max` 的人，每一次抽取也都跑在 max。拿兩場真實 session 量測，每次抽取
  有 90–95% 的時間花在存下第一筆記憶之前的思考，全程 261–355 秒。wrapper 與
  `ccmem-backfill` 現在把抽取固定在 `high`：用出貨的腳本對同樣兩場跑了九次，每次 25–42
  秒，每次存 3 到 5 筆，平均跟 max 時一樣多。互動 session 仍照你自己設的 effort。

  這個固定值會蓋過你原本的 effort，不管是 export 的、寫在 settings 的，還是根本沒設，所以
  沒設過的人，抽取的 effort 反而比以前高。什麼都沒設時，Claude Code 跑 Sonnet 5.5（在
  Anthropic API 上 `--model sonnet` 就是它）用的是 medium。同樣兩場 session 各跑一次：
  medium 花了 15 秒和 20 秒、存下 2 筆和 4 筆；high 是 40 秒和 26 秒、各存 5 筆，輸出
  token 是 medium 的 1.1 到 2.9 倍。想回到 medium，設 `CCRECALL_EXTRACT_EFFORT=medium`
  （見「新增」）。

  wrapper 是開 shell 時 source 進來的，要重開終端機或重新 source 才會生效。

### 安全

- **抽取只拿得到它用得到的工具。** 抽取讀的 transcript 連它自己的 prompt 都當成不受信任
  的資料，過去卻是在 `--dangerously-skip-permissions` 下、帶著你登記的所有 MCP server
  執行：Bash，還有你接上的 Gmail、Google Drive、Calendar connector，全程不會先問一聲。
  現在只啟動 ccRecall 自己的 MCP server（`--strict-mcp-config`），不給內建工具
  （`--tools ""`），白名單只放 `recall_save` 和 `recall_query`，並以
  `--permission-mode dontAsk` 直接拒絕其他工具、不再詢問；skill 也一併關掉。沒有
  ToolSearch 時，模型是照 prompt 寫的名字呼叫工具，測試中有一次猜了裸名 `recall_save`
  而失敗，所以 prompt 改寫完整名稱 `mcp__ccrecall__recall_save`；偵測「把呼叫印成文字」
  的 marker（#75）也同時認得完整名稱。

  啟動的 server 是跟 wrapper 一起出貨的那份（已安裝套件或你的 checkout 裡的
  `dist/mcp/server.js`），找不到才退回 `ccmem-mcp`，並繼承 shell 的環境變數。如果你只透過
  `claude mcp add -e` 設定 `CCRECALL_DB_PATH`，請也在 shell 裡 export；daemon 安裝程式
  本來就是從 shell 讀這個值。

## [0.9.2] — 2026-10-15

### 修正

- **抽取不會再被注入記憶。** 抽取這一步本身就是一場 headless 的 `claude -p` session，
  Claude Code 會像對待其他 session 一樣執行使用者的全域 hooks，所以 ccRecall 自己的
  SessionStart 和 UserPromptSubmit hook 每次都把記憶注入給抽取模型。這些內容沒有人會讀，
  卻照樣算成「被喚醒」：`access_count` 加一、`injection_log` 多一筆，還把 startup 選擇
  留給「從沒被喚醒過」的記憶的那個優先席位用掉了。

  截至 2026-10-04 的一週內，SessionStart 的 294 次注入有 134 次、prompt 的 204 次注入有
  50 次是送進抽取 run 的。2026-09-14 到 27 日建立的 297 筆記憶裡，38% 第一次被喚醒就是在
  抽取 run 裡，而這批記憶寫入後一週內，只有 24% 曾出現在互動 session 中。

  現在 wrapper 和 `backfill-extract.sh` 啟動抽取時，會帶上
  `CCRECALL_SESSION_START_STRATEGY=off` 與 `CCRECALL_PROMPT_RECALL=off`。這兩個賦值只加在
  那一條指令前面，所以 source 這支 wrapper 的 shell 會保留它原本的設定，wrapper 啟動的互動
  session 也不受影響。抽取模型自己想查的時候，照樣可以用 `recall_query` 查記憶。

  跨過這次變更比較遙測數字時，有兩件事要注意。第一，抽取 run 不會再往
  `startup-recall.log.jsonl` 寫一列，因為關掉的 hook 在記錄之前就返回了；量測的那一週，
  這類列佔 61 列中的 28 列。第二，抽取模型用 `recall_query` 查到的記憶仍然會算成被喚醒，
  那條路是 MCP 工具呼叫，不經過 hook。

- **daemon 重新索引 session 時，`recall_save` 不會再因為 "database is locked" 失敗。** daemon 和
  MCP server 寫的是同一個 SQLite 檔，daemon 重新索引大型 session 時，會持有寫入鎖好幾秒。帶 key
  存記憶會跑一段 upsert，它用的是 deferred transaction，第一步是讀取；SQLite 在讀取交易升級成
  寫入時不會呼叫 busy handler，所以存檔在 0 ms 內就失敗，`busy_timeout` 完全沒派上用場。只要
  存檔剛好落在重新索引的期間就會失敗，新 key、既有 key 都一樣。現在 upsert 一開始就用
  `BEGIN IMMEDIATE`，在讀取之前先拿寫入鎖，這一步會等 busy handler，存檔會等 daemon 放鎖。

- **Claude Code 2.1.300 新增的請求重放紀錄，不再被當成訊息索引。** 從 2.1.300 起，Claude Code
  會在 session transcript 寫入三種新紀錄，讓分享出去的 transcript 能完整重現每一次 API 請求：
  `api-request`（請求參數）、`api-request-shape`（system prompt 和工具定義）、
  `api-request-blob`（送出當下的訊息副本）。`parseLine` 會把每一筆能解析的紀錄都當成訊息，
  所以三種全被算了進去。blob 還帶有 `role` 和 `content`，它複製的那則訊息，工具呼叫和文字因此
  又被算了一次；而且 blob 複製的是實際送出的請求，system 角色的訊息、Claude Code 附加在使用者
  發言上的 context 這類 transcript 不會記成訊息的文字，也跟著被帶進來。blob 沒有 `uuid`，
  專門用來剔除重播紀錄的 UUID 去重擋不到它。

  2026-10-15 拿七份 2.1.300 的 transcript，各用修正前後的 parser 解析一次比對：

  - 每個 session 的訊息數裡，有 16–28% 是這三種紀錄。
  - 工具次數最多被灌成兩倍（其中一場的 `Edit` 從 72 次變成 144 次），session 摘要的活動描述、
    `session_files` 裡每個檔案的操作次數也跟著灌水。
  - tag 偵測會掃過所有訊息文字，多出來的文字讓幾乎每條規則都命中：兩場已結束的 session 分別
    標了 21 和 22 個 tag，略過這些紀錄後是 15 和 19 個。tag 會變成 `session_topics`，組成各專案的
    `knowledge_map`；Tier 0 的 startup 選擇，是看一則跨專案記憶有多少比例的 topic 出現在這張表裡
    來排序。四個專案裡有三個本來就有這些多出來的 topic，第四個多了三個，其中一個有 70 則跨專案
    記憶帶著。
  - 摘要的 intent 那一行，七份都沒有變。

  subagent 的 transcript 不產生摘要，所以只有訊息數算錯。

  現在 `parseLine` 遇到這三種類型會直接回傳 `null`。migration v27 會清掉 2026-10-14（2.1.300
  發布當天）以後結束的 session 和 subagent 存下來的 mtime，讓下一輪索引用修好的 parser 重讀
  一遍。前提是 transcript 還在：Claude Code 預設 30 天後刪除 transcript，檔案已經不在的 session
  會停在灌水後的數字。

  升級的順序很重要：升級完立刻重啟 daemon，之後才開任何 Claude Code session，包括 wrapper 在
  session 結束時啟動的那次抽取。v27 由第一個用新版打開資料庫的 ccRecall 程序執行，新 session 的
  MCP server 也算在內。如果那時舊 daemon 還在跑，它最晚十分鐘內就會用舊 parser 把那些 session
  重讀一遍，而 v27 已經記成跑過，不會再跑。要補救，就清掉存下來的 mtime，再重啟一次 daemon：

  ```sh
  sqlite3 -cmd ".timeout 5000" ~/.ccrecall/ccrecall.db \
    "UPDATE sessions SET file_mtime = NULL WHERE ended_at >= '2026-10-14';
     UPDATE subagent_sessions SET file_mtime = NULL WHERE ended_at >= '2026-10-14';"
  ```

  `~/.ccrecall/ccrecall.db` 是預設路徑；有設 `CCRECALL_DB_PATH` 的話，改用那個路徑。

- **Claude 工作中途送出的訊息，抽取現在看得到了。** Claude 忙的時候打的訊息會先排進佇列；如果這一輪
  結束前 Claude 還會再呼叫一次 API，Claude Code 就把訊息併進那次呼叫，transcript 裡只留一筆
  `queued_command` attachment，不會有使用者訊息的紀錄。抽取用的 transcript 只讀 user 和 assistant
  紀錄，這樣被併進去的訊息因此全部看不到：2026-10-15 磁碟上的 198 份 transcript 裡有 254 則，其中
  221 則所在的 session 事後有被抽取，這 221 則裡有 143 則是使用者自己打的話，例如做到一半時給的更正。

  現在 transcript 會在訊息送到 Claude 的那個位置，用 `--- human [<uuid>] ---` 收錄它們。Claude Code
  用同一套佇列送來的背景任務通知，仍然不收。另外兩種不是使用者在說話的 turn，不管出現在哪種紀錄裡，
  都改用自己的 header：使用者轉進來的 side agent note（`--- side-agent note [<uuid>] ---`），以及
  其他 Claude session 傳來的訊息（`--- peer session [<uuid>] ---`）。抽取的 prompt 也告訴模型，這兩種
  都不是使用者自己的決定。`backfill-extract.sh` 抽的是同一份 filter，補抽的 session 拿到的
  transcript 也一樣。

  拿同樣那 198 份 transcript 重跑，254 則裡有 252 則現在看得到，另外 2 則落在 200KB 上限之後。
  沒有撞到上限的 session，舊 filter 產出的每一段都還在。

## [0.9.1] — 2026-09-22

### 修正

- **路徑大小寫跟索引裡不一樣時，抽取不會再整場跳過。** macOS 的檔案系統不分大小寫，
  所以 `cd ~/notes` 進得去真名叫 `Notes` 的目錄，而 `$PWD` 留下的是你當下打的那個寫法。
  Claude Code 是用真實路徑去命名 `~/.claude/projects/` 底下的資料夾的，於是 wrapper 拿
  `-Users-…-notes` 去問 `/session/last`，索引裡的卻是 `-Users-…-Notes`。查不到，wrapper
  就記下 `mode=skip reason=no-session-id`——那場 session 的抽取從頭到尾沒有跑過。

  真正讓它藏起來的是：skip 記的 `exitCode` 是 `null`，所以它在哪裡都不算失敗——不算在
  exit code 的遙測裡，不算在重試路徑裡（那條要求 exit 0），也不算在
  `backfill --from-log-all` 裡（那個撈的是非零退出）。skip 一直都有連同 `cwd` 被記下來，
  只是從來沒有人去讀它。

  分得出成因的案例裡有一半是這個：帶著 `cwd` 的 14 筆 skip 中有 7 筆（另外 56 筆早於
  `cwd` 這個欄位，無從分類）。其中四場 session 的逐字稿還留在磁碟上、各 575KB–1.7MB，
  卻一筆記憶都沒抽出來，已用 `backfill-extract.sh` 補回。

  現在精確比對查不到時，會退一步做不分大小寫的比對。它就只是 fallback：在分大小寫的
  檔案系統上，`/foo` 跟 `/Foo` 是兩個不同的專案，所以精確命中永遠優先，而一種寫法同時
  對上多個專案時寧可回空，也不去抽錯專案的 session。

  影響範圍只有 `/session/last`。`/session/end` 認的是 session UUID，而記憶注入從來沒被
  影響過——SessionStart hook 收到的是 Claude Code 自己的 `cwd`，不是 shell 的 `$PWD`。

- **SessionEnd hook 不再在每個 one-shot session 以 `Hook cancelled` 收場。**
  `claude -p` 和 `claude update` 跑完都會在終端留下
  `SessionEnd hook [...session-end.mjs] failed: Hook cancelled`。Claude Code 在退出路徑上
  約 1.3–1.6 秒就會 abort SessionEnd hook（用階梯 `sleep` hook 二分實測：1.3s 過、
  1.6s 被砍），而 `/session/end` 當時阻塞在一個實測 ~1.55s 的 rescue reindex 上——
  每次都在終點線前一步被殺掉。

  真正損失的是 hook 自己的診斷訊息，不是記憶：rescue reindex 跑在 **daemon** 進程裡，
  殺掉 hook 從來不會取消它，session 一直都有被索引（已對一次被 abort 的 one-shot
  run 查 `sessions` 資料列驗證）。可見代價是每次 headless 調用都出現一行紅字錯誤，
  外加 hook 印到 stderr 的內容永久遺失——而那正是它報告 skip 原因與失敗模式的地方。

  現在 hook 送 `{ sessionId, wait: false }`，endpoint 在 miss 時不 await 就啟動 rescue，
  直接回 `202 { reindex: 'queued' }`。索引保證不是消失、是往下游移了一站：
  `coalesceRescue` 從不丟棄 joiner，所以 extraction wrapper 的 `/session/last` miss 會
  join 同一個 in-flight run 並為它阻塞——而 wrapper 不是 hook，沒有 abort window 可被砍。
  `wait` 預設 `true`，手動 caller 與舊版安裝的 hook 維持原本阻塞式的 200/404 契約。

---

## [0.9.0] — 2026-09-18

### 新增

- **抽取沒產出東西時會自動重跑一次。** 0.6.0 加的靜默漏抽偵測看得到失敗，卻什麼
  也沒做——模型把 `recall_save(...)` 印成文字的那種跑法，記憶就一直留在資料庫外面，
  直到有人剛好看了終端機一眼。拿其中一次失敗**用同一個模型**重跑，第一次嘗試就抽
  出四筆，這才是重試值得花的理由：那不是模型能力的天花板，只是從來沒有人重跑過。
  只重試一次，不做迴圈——第二次還失敗是該浮上來的訊號，不是該繼續付錢的事。

### 變更

- **抽取改用 Sonnet 5，不再用 Haiku 4.5**，正式 wrapper 與 backfill 救援腳本兩處
  都改。理由是記憶品質，不是可靠度。

  一筆記憶只有前 149 字進得了注入，所以開頭在敘述問題的記憶送到時是不能用的——
  `extraction-prompt.md` 自己把「處方前置」標為最重要的一條。用 11 份真實 transcript、
  86 筆記憶做盲審，判準在任何資料產生之前就寫死、來源在所有判定寫完之後才揭曉：
  **Haiku 56% 處方前置，Sonnet 84%**。改用逐份 transcript 的配對比較——也就是把
  「某份 transcript 本來就比較難」這個因素控制掉——兩邊都有產出的 9 份裡 Sonnet 贏 7 份，
  平均 **+32 個百分點**（Wilcoxon p = 0.0273；把整批漏抽算 0% 則 p = 0.0068）。

  可靠度**不是**理由，也不拿它當理由：Haiku 有 2/10 份 transcript 完全沒產出、Sonnet 是 0，
  但這個樣本數下差異並不顯著（Fisher p = 0.47），而且上面那個重試機制本來就抓得到那兩次。

  代價是 2.9 倍的時間（11 份 transcript 合計 927 秒 → 2712 秒）與 2 倍的單價。抽取是在
  對話結束後，在同一個終端機裡同步跑完的；跑完之前，那個終端機都被佔著。

  有一件事值得誠實寫下來：第一批 4 份 transcript 量到的是 44% 對 90%，第二批獨立的 6 份
  量到 65% 對 79%——後者單獨看在這個樣本數下並不顯著（p = 0.34）。第一批是運氣好的抽樣。
  這個決定靠的是合併與配對的結果，不是第一批那張漂亮的表。

### 修復

- **我們一直用一個大約八次只看得到一次的偵測器在量失敗率。** 既有的 marker 只認得
  一種失敗長相：模型把呼叫語法印出來。另一種——模型安靜地什麼都沒做——在遙測裡
  跟「這場對話本來就沒東西好存」是 byte-identical，而這句話程式碼自己的註解已經
  寫了好幾個月。

  拿 257 次乾淨抽取去跟資料庫對帳才有數字：19 次零寫入，其中 12 次是 transcript
  太短或已被清掉、零本來就是正確答案，但**有 7 次握著 52–200KB 的實質內容卻一筆
  都沒存**，marker 一個都沒抓到。現在抽取會去查這次到底寫進幾筆 `agent-inferred`
  記憶，實質 transcript 卻零寫入就照它的真面目報成可疑漏抽。

  有一條計數規則值得寫下來，因為搞錯它正是這件事被藏住的原因：使用者在對話中手動
  存的記憶是 `explicit`，**不算**抽取的產出。把它們算進去，壞掉的那次看起來就是成功的。

  資料庫一律唯讀開啟，而且測試直接斷言「透過這個 handle 寫入會失敗」，不是信任意圖
  ——這是 wrapper 第一次碰資料庫，而 ccRecall 的契約是唯讀。查詢根本跑不起來時
  （沒有 `sqlite3`、沒有資料庫、資料庫被鎖），結果是「未知」而不是零：沉默不等於
  失敗的證據，把它當證據會讓沒裝 `sqlite3` 的機器每次都重跑。

  遙測列多了 `retried`、`transcriptBytes`、`memoriesWritten`，下一個要量這件事的人
  就不必再從資料庫回推一次。

---

## [0.8.2] — 2026-09-16

### 修復

- **`backfill-extract.sh` 裝起來根本不能執行** — 它自己 usage 寫的那行指令，對
  從 npm 安裝（而不是 clone repo）的使用者來說是 permission error。檔案在 repo
  裡是 `100755`，發出去卻是 `-rw-r--r--`：`pnpm publish` 會把 tarball 裡的權限
  正規化，`bin` 欄位列到的路徑發 755，其餘一律 644，不管 git 記的是什麼。所以
  repo 自己的 mode 從頭到尾都修不了這件事。現在它是 `bin` 項目 **`ccmem-backfill`**，
  這既決定了權限，也把它放上 `PATH`——救援工具終於是一個指令，而不是一條要自己
  去 `node_modules` 裡面翻的路徑。

  「透過 symlink 被呼叫」對它是全新的處境，而它本來撐不過去：對
  `~/.npm-global/bin/ccmem-backfill` 取 `dirname "${BASH_SOURCE[0]}"` 會落在 bin
  目錄，而它要讀的 wrapper 和 prompt 檔都不在那裡，於是死在「wrapper not found」。
  現在它會先把 symlink 鏈解開。從 checkout 跑——也就是它過去唯一被跑過的方式——
  這兩個問題都碰不到，這正是它們能一路活到套件被裝起來的原因。

---

## [0.8.1] — 2026-09-16

### 新增

- **`scripts/backfill-extract.sh`：把已經丟掉的 session 抽回來** — 下面那個修復只
  保得住從現在開始的 session。已經失敗的那些其實救得回來：Claude Code 還留著它們
  的 transcript，這支腳本就是拿它們重跑一次抽取，prompt 一樣走 stdin。`--from-log`
  會讀 `~/.ccrecall/extract.log.jsonl`，挑出被這個 bug 殺掉的 session，而且兩種措辭
  都認——shim 回的 `argument too large`，以及 Linux 核心回的 `Argument list too
  long`。只認前者的話，在「核心自己就會擋、連 shim 都不需要」的那個平台上反而會
  什麼都找不到。
  `--dry-run` 只解析、報告，不執行；已經有記憶的 session 預設跳過，除非加
  `--force`。

  它報告的寫入筆數是查資料庫前後差值算出來的，不是看 exit code：乾淨退出卻零寫入
  正是讓 #75 藏了好幾個月的那個形狀，所以它會被報成失敗，而不是讀成成功。jq 的
  transcript filter 是執行時從 wrapper 裡抽出來的，不是複製一份，兩邊不會各自漂移。
  第一次實跑救回四個 session、20 條記憶，每一條都標記成 `agent-inferred`，不會蓋掉
  任何手寫的內容。

### 修復

- **長 session 不再靜默地整場抽不到任何東西** — session 結束後的記憶抽取，是把
  整份 transcript 當成單一個 argv 參數交給 `claude -p`，上限設在 200,000 bytes。
  但有兩道天花板比這個上限更低，撞到哪一道取決於你在哪裡跑：
  - **在 Linux 上是核心本身。** `execve` 會拒絕任何超過 `MAX_ARG_STRLEN` 的單一
    參數——32 個 page，在 4 kB page 的系統上就是 131,072 bytes——回 `E2BIG`。
    這跟終端、wrapper、shim 都無關，直接打到 Linux 使用者身上。但這個數字是跟著
    page size 走的，不是固定值：常見的 4 kB page 下，transcript 的實際可用額度大約
    只有 123,000 bytes，而上限卻開到 200,000；換成 64 kB page，天花板就變成 2 MiB，
    遠高於上限。所以 page 較大的系統——部分 aarch64 發行版預設如此——從來不受影響。
  - **在 macOS 上是包住 `claude` 的終端。** macOS 自己沒有單一參數上限（實測：
    900,000 bytes 的參數照樣過，只受總量 `ARG_MAX` 1,048,576 限制），所以純
    macOS 從來不受影響——但自己裝一支 `claude` shim 的終端可以加上一道。cmux 對
    單一參數設 122,880 bytes，超過就在 Claude Code 啟動前回 exit 2。

  兩種情況的結果一樣：那次執行 0 秒結束、一條記憶都沒存——不是漏抽幾條而是整場
  全滅，而且是靜默的，因為唯一留下原因的地方是遙測紀錄裡沒人會去讀的 `stderr`
  欄位。腳本自己的 `head -c 200000` 上限比這兩道真正的天花板都高，所以那道閘門
  結構上永遠不會觸發。同一個專案的三個真實 session 說明了這件事的形狀：151,344
  與 135,675 bytes 兩筆全滅，而 114,067 bytes 那筆只剩 936 bytes 餘裕就過關了
  ——這從來不是「最近才壞掉」，只是 session 一直都剛好擦著一道沒人知道存在的線
  通過。現在 prompt 改走 stdin，兩道天花板都管不到它。`command claude` 從來擋
  不住這件事：shim 掛在 PATH 上，而 `command` 跳過的是 shell function 與
  alias，不是 PATH。修復前已經損失的 session 沒有真的消失——Claude Code 仍然把
  它們的 transcript 留在 `~/.claude/projects/` 底下，事後還抽得回來。
- **抽取失敗現在會在終端說出原因** — 以前只印 `extraction exited with code 2`
  就沒了，真正的原因得自己去翻 `~/.ccrecall/extract.log.jsonl` 才看得到。現在
  stderr 的第一行會跟著 exit code 一起出現。

---

## [0.8.0] — 2026-09-12

### 新增

- **抽取出來的記憶可以指出自己來自哪一則訊息** — `memories.message_id` 1,639 筆
  全是空的，而卡住的從來不是 schema：欄位與 `recall_save` 參數本來就都在。真正的
  原因是抽取用的 transcript 每一輪都標成 `--- human ---`，長得一模一樣，模型根本
  無從指認。現在標頭帶上訊息 uuid（`--- human [<uuid>] ---`），prompt 要模型回報
  那筆記憶來自哪一則訊息的 uuid，寫入端再拿它跟該 session 真正有的訊息核對——對不
  上的直接丟掉，記憶照存。來源資訊只增不減，不會反過來擋住內容。**但存下來的出處
  並不代表那則訊息證明了這筆記憶。** 兩邊的文字沒有任何比對，核的只有「這個 uuid
  存不存在」和「屬不屬於這個 session」，prompt 裡對模型也是這樣講的。它換到的是
  「掰出來的 uuid 進不去」，而這正是這個欄位值得填的全部理由——一個裝得下捏造值的
  出處欄位比空的更糟，因為它看起來像證據。代價是 transcript 每則訊息多約 40 bytes
  （實測：151 則訊息的 session 增加 4.93%），已經頂到 200KB 上限的 session 會從尾
  端少送這麼多。
- **記憶開始記錄「是誰寫的」，自動抽取不再蓋掉你手寫的內容** — 自動抽取與手動
  儲存走的是同一個 `recall_save`，寫入端本來分不出兩者。後來的抽取只要撞到同一個
  `key` 就整條取代既有記憶：content、type、confidence，連 access 歷史與壓縮層級
  都被 upsert 一併歸零。現在 `recall_save` 多一個選填的 `origin`
  （`explicit` | `agent-inferred`，schema migration v26），`agent-inferred` 的
  寫入撞到既有的 `explicit` 記憶時會被擋下。其餘組合維持後寫的贏，包括
  `explicit` 蓋過 `agent-inferred`——那正是你在修正抽取器，而且會把該筆升級成
  `explicit`，之後的抽取無法把修正再蓋回去。被擋下的寫入仍會補上該筆原本沒有的
  session id：來源資訊只增不減。沒標記的寫入預設為 `explicit`，這是保守方向——
  抽取忘了帶參數只會過度保護它自己那筆，不會毀掉你的。既有資料以 `session_id`
  回填，那是代理推斷而非還原出來的真值，migration 註解已寫明。
- **「記憶到底有沒有幫上忙」的三臂比較跑分器**（`evaluation/`，`pnpm eval:demo`）
  —— 目前所有指標量的都是檢索層：正確的那筆有沒有回來、有沒有送進注入、有沒有被
  重複浮出。沒有一個回答得了
  [#71](https://github.com/tznthou/ccRecall/issues/71)。這支跑分器把同一個問題
  放進三種證據條件跑：真正的檢索路徑、一個刻意寫笨的詞袋基準、以及完全沒有記憶，
  然後比較結果。**基準那一臂才是關鍵**：贏過「沒有記憶」只證明有 context 比沒有
  好，贏過一個 15 行的排序器才撐得起我們這套排序機制。答題的 callback 只收到
  `{ question, evidence }`，分不出自己在哪一臂；每個案例把語料載入專屬的資料庫，
  絕不開啟正式庫；另有一個案例的語料根本答不出它自己的問題，讓整套有個底線——
  指標一旦開始量的是模型自身知識就會被它抓到。demo 走離線 stub 模型，不需要
  API key、零成本，也不宣稱任何答案品質。**首次結果（n = 5，stub 模型）：笨基準
  領先，0.600 對 0.400。** 兩個已知弱點解釋了它：改述、以及沒有空格的中文問句。
  五個手寫案例定不了任何結論，但三臂確實分得開、底線也穩定停在零。
### 修復

- **`~/.ccrecall` 跟裡面的東西現在只有你自己讀得到** —— 這個目錄裝著資料庫（全部
  記憶、全部 session 標題），還有每一列都帶 `cwd` 的遙測記錄——那是你的帳號名稱，
  以及你做過的每一個專案名。建立這個目錄的地方有四處，只有一處給了 mode，所以誰先
  跑到誰說了算。實際上先跑到的是 session-start hook：每開一次 session 就跑一次，
  而它沒給 mode——預設安裝下留下 `0755`，在好幾個發行版預設的 `umask 002` 下則是
  `0775`，同機器上的其他使用者寫得進去。資料庫檔案本身是 `0644`：全世界可讀，在
  dogfood 機器上那是 106MB 的記憶。

  四個建立者現在一律把目錄開成 `0700`，資料庫、遙測記錄與 integrity alert 則是
  `0600`。**既有安裝也會被修好，不是只有新裝的** —— `mkdirSync` 不會動既有目錄的
  mode，寫檔時的 `mode` 也只在建檔當下生效，所以少了明確的修復動作，這個修法對任何
  已經裝了 ccRecall 的人等於沒發生。修復刻意只限 `~/.ccrecall` 底下的路徑：PR #94
  試過對可設定的路徑重設 mode，結果把使用者自己的專案目錄從 `0755` 改成 `0700`，
  前後被 revert 兩次。建立者可以決定自己建的目錄要什麼 mode，但不能去改一個本來就
  在那裡、而且不屬於我們的目錄。

  這個失效在結構上就是無聲的——目錄掉回 `0755` 不會報錯，每一筆查詢都照常跑，也不
  會出現在任何 diff 裡。只有直接對 mode 下斷言才抓得到，所以現在每個建立者都有一
  條。([#95](https://github.com/tznthou/ccRecall/issues/95))

- **Token 預算開始計算 hook 真正寫出去的東西** —— 「不超過 300 tokens」這個契約
  只算了 `content`，沒算 `- ` 前綴、confidence 後綴、`[key: …]` 把手，以及包在
  外面的 header 與 footer。2026-09-11 對真實 hook 實測（語料形狀的 payload）：
  endpoint 宣稱 225，hook 實際吐出 **363**。現在每行以渲染後的樣子計價、chrome
  先預留，`totalTokenEstimate` 回報的是整段輸出的大小而不只是那幾行。
  `DEFAULT_MAX_TOKENS` 由 300 提高到 400、對話中檢索的預算由 120 提高到 170，
  讓送到讀者眼前的記憶數量維持不變——**這不是多送內容，是讓契約不再是虛構的。**
  改動後端到端實測：契約 400、endpoint 宣稱 372、hook 吐出 366、一樣送 5 行。
- **對話中檢索不再因為單一記憶超出整個預算而整個沉默** —— 中文記憶大約每個字
  一個 token，在 149 字元上限下單獨一條就可能超出預算，呼叫端會收到空清單，
  與「沒有相關記憶」完全分不出來。現在第一行會被裁到放得下，而不是整條丟掉。
  預算依然不會被突破，而裁到只剩碎片、講不出東西的行則寧可不送。
- **SessionStart hook 不再自己寫死預算數字。** 它固定送 `maxTokens=300`，
  於是已安裝的舊 hook 會蓋掉後來升級過的服務。預算政策歸 daemon 管，
  跟對話中檢索的 hook 早就採用的做法一致。

### 變更

- **Tier 0 跨專案選擇改為 project-specific** — startup 用來浮現「其他專案」記憶
  的那三個席位，排序第一鍵是 `confidence DESC`，於是少數 `confidence = 1.0` 的
  記憶長期壟斷席位，1.0 以下的無論多相關都拿不到。三個排序鍵沒有一個是
  project-specific，所有專案其實在同一份全域排序上取前三：實測 80 個專案，整個
  語料庫只發得出 32 條不重複記憶，而且同一組三條在其中 15 個專案完全重複。

  排序改為 `相關性 band → 最久沒注入 → confidence`。band 用「這條記憶自己的
  topic 有多少比例落在當前專案」評分，是第一個會因專案而異的鍵。它刻意做成二元
  而非連續分數：分數若近乎每條唯一，rotation 只會在完全同分時才觸發，等於把
  confidence 壟斷換成相關性壟斷。另有 rank 保底，即使沒有任何記憶跨過比例門檻，
  仍讓比例最高的前 `TIER0_RELEVANCE_MIN_POOL` 條進 band。真正在選記憶的是保底不
  是門檻：80 個專案裡有 63 個，跨過比例門檻的記憶數少於保底名額，其中 52 個的候
  選集仍大於保底名額——那 52 個才是保底真的在挑人，剩下 11 個候選集本來就不足，
  保底等於整池放行。

  改動後同一組量測：整個語料庫發出 **74 條不重複記憶**（2.3 倍），最常重複的那組
  結果從 15 個專案降到 6 個——這 6 個是候選集為空的專案，真正共用同一組三條的最大
  一群只有 4 個。Tier 0 查詢延遲 3.9ms → 6.9ms（平均），最慢的單一專案約 22ms，
  對照的是 plan 給 Tier 0 的 30ms 門檻。

  band 用的是「匹配 topic 佔該記憶總 topic 的比例」而不是原始交集數：記憶的 topic
  數會跟著內容長度走（全語料庫 Spearman +0.78），直接用交集數就會重演 L1 那次的長
  度偏差。正規化擋掉了「長記憶靠 topic 數量取勝」，但沒有讓 band 對長度中立——除以
  一個長度代理變數只會把相關性翻向負的（逐專案中位數 −0.53），不會抵消掉。

- **抽取改成先寫處方，不先講故事** — 一條記憶送進 session 時只有前 149 個字元，
  而原本的寫法把可執行的那段擺最後：現象、根因，最後才是該怎麼做。實測 118 條帶
  明確處方標記的記憶，其中 116 條——**98.3%**——標記落在截斷線之後，中位位置 446
  字元，是截斷線的三倍。送到眼前的是一份被拿掉處方的現象報告，這解釋了為什麼召回
  看起來很健康、同樣的坑卻一直重踩。extraction prompt 現在要求把動作寫進第一句。

  驗收刻意沒有交給量測腳本，而這個決定是對的。腳本找的是 `Mitigation:` 這類標記，
  但一條「第一句就是處方」的記憶根本沒有理由再掛標記，於是在那把尺底下這個改動讀
  起來像退步：改動後可定位的 17 條裡 0 條落在線內，改動前是 54 條裡 1 條。同樣兩個
  窗口抽出 79 條做人工盲審——判準事先寫死，兩組混合打散、判完才揭曉——結果相反：
  **改動後 40 條中 28 條，改動前 39 條中 13 條**，Fisher exact p = 0.0016，而那 28
  條裡有 23 條全文根本沒有任何標記。仍有約三分之一的記憶開頭先鋪背景；這些逐條讀過
  全文，處方都寫了，只是落在截斷線之後。那三分之一是截斷線的問題，不是 prompt 的
  問題。

- **`scripts/l3-prescription-position.py` 改成量可操作性，不量有沒有標記** — 承上，
  標記定位器已經不是適合這批文字的儀器。新的定位器找的是「撐過截斷還讀得到的指令」，
  它的動詞表來自對語料自己做的頻率掃描，不是憑印象寫出來的。標記定位器保留為對照
  口徑並列印出；當兩者以上述方向矛盾時，腳本會直接指出哪個數字不該引用。附帶三個
  旗標：`--test`（合成案例，完全不碰資料庫）、`--self-check`（拿人工標註集替定位器
  打分，開發集與 holdout 分開報——因為定位器是看著第一批調的，recall 在那裡 0.75，
  在凍結後才標註的那批是 0.48）、`--until`（框住窗口上界；少了它，一次「改動前」的
  量測會把它自己要當對照組的那一段一起算進去）。後續審查在這份工作裡找到的九條缺陷
  記在 #117，刻意不在這一版修。

## [0.7.2] — 2026-08-18

### 修復

- **`rm` 被 alias 攔截時，extraction stdout capture 從未被刪除** — wrapper 被
  source 進使用者的互動 shell，三處裸 `rm -f --` 都會經過使用者的 alias 解析；
  垃圾桶式 alias 不接受 `--`，自 #66 起三處全數靜默失敗，原始模型 stdout 留在
  磁碟上直到 60 分鐘的年齡清掃才消失（設計意圖是一秒內刪除）。三處一律改為
  `command rm`，對齊既有的 `command claude` 防護；regression test 在真實互動
  zsh 加敵意 alias 下執行 shipped 的那幾行，兩條展開路徑（source 時的
  parse-time 展開、trap 觸發時的 alias 展開）分開驗證。（#99）
- **`recall_query` 要呼叫端把查詢放寬，實作卻在收窄** — 工具描述要求「給更多詞
  而不是更少」，前提是詞會 OR 連接、BM25 依文件命中幾個詞來區辨。但
  `queryMemories` 把每個詞包上引號後用空白連接，FTS5 讀成隱含 AND，於是多給詞
  是縮小而不是放寬結果集：七個詞的查詢回零筆，同一組詞改成 OR 連接則正確的那筆
  記憶排第一。失敗長相是 `No memories found`——與「這筆記憶不存在」無從區分，
  所以會被讀成沒有，而不是壞了。`queryMemories` 改為 OR 連接；`searchSessions`
  刻意保持 AND：session 搜尋是在已知語料裡收窄，記憶檢索是在未知語料裡放寬，
  兩者共用同一個連接語意正是問題根源。逐詞引號包裹沒有動，operator injection
  仍然擋住，短 token 的 LIKE fallback 也維持 AND。描述裡「CJK 查詢不會有任何
  命中」同樣有誤，一併更正——trigram tokenizer 索引不了任何少於三字元的詞，
  與語言無關。（#101）

## [0.7.1] — 2026-08-10

### 變更

- **`recall_query` 的工具描述誤述了自己的範圍** — 原本寫「project-aware
  ranking」與涵蓋「across sessions and projects」，但實際上是 project 硬過濾：
  其他專案的記憶根本不在結果集裡。模型讀了舊描述就無從分辨「這裡沒有」和
  「被擋住了」，於是空結果被當成「這個知識不存在」的證據。新描述明講範圍，
  補上「沒人提起過去時也該查」的觸發條件（決定架構模式或引入依賴之前），
  並寫明查詢構造：詞給多不給少（索引是 trigram + BM25，靠匹配詞數區辨）、
  不要用 `AND`、把概念轉成英文（中文查詢零命中）、查模式的通用名稱而非本專案
  的專有名詞。依據是 180 組由「重複發現」記錄建成的跨專案配對；本機 recall
  telemetry 顯示真實 `recall_query` 呼叫有 66% 零命中。

### 修正

- **telemetry log 的保護有三個洞：會洩漏，也繞得過** — #89 帶進來的保護會把
  `extract.log.jsonl` 以 `0600` 建立、既有檔案也修回 `0600`。這次補掉其中三個洞。

  建檔那一步是唯一沒加 `2>/dev/null` 的。log 無法被保護時，shell 的重導錯誤會在
  stderr 印出完整路徑——正是那個權限要遮住的帳號名與專案名。靜默降級是這個函式的
  契約，要不要說話由呼叫端決定。

  一個別的本機使用者寫得進去的目錄，等於讓對方可以先在 log 的路徑上種一個
  symlink，接著 `chmod` 跟寫入都會跟著它走——這道保護會一邊回報成功，一邊改掉
  受害檔案的權限，再把使用者的 `cwd` append 進去。現在它會拒絕 symlink，也拒絕
  不是普通檔案的 log。但這只是**把窗口縮小**，不是關上：檢查、`chmod`、寫入是
  三次各自獨立的路徑解析，寫得進那個目錄的攻擊者仍然可以在它們之間種進去而贏得
  這場 race。要真的關上得用 `open(O_NOFOLLOW|O_APPEND)` 加 `fchmod` 在同一個
  descriptor 上完成，shell 寫不出來——真正的解法是那個目錄本來就不該讓別人寫。

  這個檔案建立出來的目錄現在一律是 `0700`，而且兩條路徑都是：extraction 那條會
  在 telemetry 寫入前約九十行就把目錄建好，而 `mkdir -p` 不會動已存在的目錄，
  所以只保護後面那一個，會讓同一個函式在提早 skip 時給出 `0700`、其他情況給出
  `0755`。

  已經存在的目錄則**不會**被改權限，所以在已有該目錄的安裝上，底下那層曝險仍然
  開著。`~/.ccrecall` 在 TypeScript 那側也會被建立，而且同樣沒指定 mode
  （`src/core/database.ts`、`src/core/integrity-monitor.ts`；只有
  `src/core/recall-telemetry.ts` 有傳 `0o700`），誰先跑到就由誰決定——通常是
  `0755`，在設了 `umask 002` 的機器上是 `0775`。兩種「修復既有目錄」的做法在
  review 過程中都實作過、也都退掉了。「改權限」會去動 ccRecall 並不擁有的目錄：
  `CCRECALL_EXTRACT_LOG` 設成相對路徑時，那個上層目錄就是當下的工作目錄，實測
  把一個專案目錄從 `0755` 改成了 `0700`。「拒絕使用 group 可寫的目錄」則會讓
  umask 為 `002` 的機器——那是好幾個發行版的 user-private-group 預設——每一筆
  telemetry 都被永久丟掉，而且不會有任何訊息。修既有目錄這件事屬於上面列的那些
  建立者，另案處理。

  兩個呼叫端都以 `|| :` 結尾。它們原本包在 `if` 條件裡，而 `errexit` 對 `if`
  條件是豁免的；裸命令沒有這個豁免，所以在 `set -e` 下，一筆被丟掉的 telemetry
  會取代掉 Claude 真正的 exit status——在開了 `errexit` 的互動 shell 裡，還會
  直接把使用者的 shell 關掉。

  兩個寫入點各自配一份保護、各自寫一次重導，等於「日後每個呼叫端都要記得」才安全。
  現在統一走 `_ccrecall_log_append`——權限屬於檔案，不屬於呼叫端：只要一個沒被保護的
  寫入在寬鬆 umask 下跑過，這個 log 就會以 `0644` 重生，其他寫入者全部繼承。

  這些現在都有測試釘住：權限退回 `0644` 不會報錯，在任何 telemetry 查詢裡也看不出
  差別。保護的三個步驟各自的失敗都是實際觸發出來測的，不是靠檢查程式碼長相帶過；
  「保持安靜」這條也在 zsh 下驗過——實際 source 這支 wrapper 的就是 zsh。

- **`cwd` → `project_id` 編碼漂移讓整個專案靜默**（#89）— Claude Code 在
  `~/.claude/projects/` 底下命名資料夾的規則，是把 `[A-Za-z0-9]` 以外的每個
  字元換成 `-`。ccRecall 只換了 `/`，所以工作目錄只要含空格、`.`、`_` 或中日韓
  文字，算出來的路徑就指向一個不存在的目錄。過程零報錯：`/session/last` 回
  404，而 404 跟「這個專案還沒有 session 被索引」長得一模一樣，於是 extraction
  wrapper 讀到空的 `sessionId`，以 `no-session-id` 略過——那個字串已經有四個
  彼此無關的成因會產生。受影響的專案會無限期地一則記憶都存不進去，但它的
  hooks 每次 prompt 都照常執行。

  拿一台 dogfood 機器上所有能取回 `cwd` 的專案目錄實測：char-wise 規則重現
  24/24，舊的只換斜線規則 21/24，漏掉的三個分別是空格、`.` 和中日韓文字。
  那台機器上有一個天天在用的專案，26 個已索引 session、連續 16 次 extraction
  略過、零記憶。

  有兩個副產品值得寫下來。第一，資料庫裡**沒有任何一筆**格式錯誤的
  `project_id`——那看起來像健康，實際上正好相反：錯誤的 key 根本寫不進來。
  第二，這個編碼規則是 Claude Code 的、不是我們的，所以現在改由回歸測試釘住
  （空格／中日韓／`.`／`_`），而且明確斷言 char-wise：byte-wise 的實作——BSD
  的 `sed` 和 `tr` 給你的就是那種——每個中日韓字元會吐出三個 dash。

  wrapper 不再自己推導。`/session/last` 直接回傳 indexer 從磁碟讀到的 id，
  wrapper 原樣使用；這是移掉一份 shell 端實作，而不是再寫一份正確的。
  `extract.log.jsonl` 的 skip 列現在多記 `cwd`——查詢沒落地時唯一還在的事實，
  這次能診斷出來就是靠它。該 log 現在一律以 `0600` 建立，既有檔案也會在每次
  附加前修正權限：它會揭露帳號名稱與使用者經手的每個專案名，而在寬鬆 umask
  下第一次被建立出來的 log 會是 `0644`。兩個寫入點都走同一道保護，因為權限
  屬於檔案而不屬於呼叫端——只保護其中一個等於兩個都沒保護，先跑到的那個決定
  了模式。權限無法確保時直接丟掉該筆紀錄：少一列 telemetry 比洩漏路徑便宜。

  第五個入口是 MCP 的 `projectId` 參數，那是模型自己推導的，改 code 碰不到。
  它的描述原本只示範了斜線分隔的路徑，模型照著做，遇到含空格的 cwd 一樣會
  算出錯的 id。現在描述講明字元規則，範例本身就帶一個空格。

- **英文虛詞把持了 topic 索引**（#84，direction 3）— `STOPWORDS` 的英文半邊
  只有約 21 個詞，CJK 半邊卻有 56 個，於是 `when` 成了整張表最高頻的 key
  （244 則記憶），前十二名裡有六個是停用詞。對照常見停用詞集實測：133 個
  相異停用詞佔掉 24,047 列中的 2,224 列（9.2%）。這不只是整潔問題——所有
  topic 驅動的路徑都查這張表（Tier 0 startup 選擇、`recall_context`、L1
  對話中喚起），一個掛著 244 則記憶的 key 會在三條路徑上同時製造假匹配。

  紀律沿用 #80 的 CJK 那輪：只清純虛詞。讀起來很通用但在這個領域帶意義的
  詞刻意不收——`code`、`session`、`memory`、`files`、`pattern`、`state`、
  `check`、`run`、`zero` 全部留著。回歸測試把兩個方向都釘住，之後想「順手
  多加幾個常見字」不會悄悄削掉語意。落地前已驗證：567 則記憶少掉至少一個
  topic，**沒有任何一則變成零 topic**，所以不會有記憶掉出 `knowledge_map`
  或變成 topic 選不到。

  **既有資料庫要跑 `rebuildMemoryTopics()`。** `backfillMemoryTopics()` 的
  條件是 `NOT IN memory_topics`，在這裡會一筆都不處理——#80 記過的同一個
  坑。#84 的 direction 1 和 2（`session_topics` 與 `memory_topics` 的詞彙
  錯配）屬設計取捨，仍未處理。

- **`scripts/usefulness-report.sql` 把兩種注入來源算成同一種**（#82）—
  COVERAGE 段直接 `FROM injection_log` 沒有 source 條件，`COUNT(DISTINCT
  memory_id)` 因此把 startup 注入和 v0.6.0 對話中喚起寫進同一張表的 `prompt`
  列混為一談。同一段還報 lifetime 跨度，但這個數字只有放在近期窗口看才有
  意義。現在拆成兩張依 source 分組的表——lifetime 一張，rolling 7 天一張
  （用滾動窗口而非寫死日期）。各 source 的列不能相加：同一則記憶被兩種來源
  注入時，在各自的列裡都算 distinct。

---

## [0.7.0] — 2026-08-03

CJK topic 有 91.5% 是 singleton（Latin 是 52.1%），因為舊 extractor 只能拿
標點切漢字串：沒標點的長串直接整條丟掉，有標點的切出黏連子句碎片
（`否開始作用`）——這種 key 不會有任何其他文字再產生一次。寫入側和查詢側
都在鑄造沒人對得上的鑰匙。

### 新增

- **CJK 字典分詞**（#80）— 純漢字 token 改走 `Intl.Segmenter('zh-TW')`。
  Latin 刻意不進分詞器：ICU 會把 `better-sqlite3` 切成 `better`/`sqlite3`，
  等於毀掉索引裡佔約 97% 的 Latin 部分。
- **small-icu 防護** — 沒帶完整 ICU 資料的 build（如 Fedora 的 `nodejs`
  沒裝 `nodejs-full-i18n`）建構 segmenter 是 SIGSEGV 不是可攔的例外
  （[nodejs/node#51752](https://github.com/nodejs/node/issues/51752)），而本模組
  在 daemon import 時就載入。改在建構前檢查
  `process.config.variables.icu_small`，這類 build 降級回舊切法。並導出
  `SEGMENTER_OK` 讓 CI 驗證 runtime 真的在做字典分詞而不是靜默降級。
- **`rebuildMemoryTopics()`** — 對每一則記憶重算 `memory_topics`，包含已有
  topic 者。`backfillMemoryTopics()` 的過濾條件是 `NOT IN memory_topics`，
  語料補完後它就處理零筆——extractor 本身換版時完全派不上用場。
  `scripts/backfill-memory-topics.ts` 新增 `--rebuild`，附前後 topic 數的
  dry-run 投影。
- **CJK stopword 擴充** — 分詞後虛詞會以獨立 token 出現，故過濾純虛詞
  （`是否`、`因此`、`目前`…）。刻意保守：帶專案語義的詞即使看起來泛用
  也保留。

## [0.6.0] — 2026-08-02

記憶只在第 0 秒被端出來一次。session 之後跑幾小時、轉到什麼題目，都不會再
查一次記憶庫——這就是 `recall_query` 佔全部記憶浮現不到 1% 的原因。這一版
補上第二個觸發點，讓注入時被切掉的內容可以用 `recall_query` 撈回全文，並讓一個長期隱形的
extraction 失敗現形。

### 新增

- **對話中喚起記憶** —— 新的 `UserPromptSubmit` hook
  （`hooks/user-prompt-submit.mjs`），後端是 `GET /memory/prompt`。從 prompt
  抽出 topic，在 session 進行中撈出相關記憶。

  設計上刻意節制，因為注入的 context 會累積在對話裡而不是被替換
  （[claude-code#40216](https://github.com/anthropics/claude-code/issues/40216)）
  ——每次注入都是永久的重量。太短的 prompt 和斜線指令連網路請求都不發；
  本 session 已經給過的記憶不再重複；每個 session 上限 8 則；300ms 逾時；
  任何錯誤都靜默放行。在 742 則記憶的庫上實測端到端約 40ms。
  設 `CCRECALL_PROMPT_RECALL=off` 可關閉。

  排序用 topic 的逆文件頻率，以專案為範圍計算，並除以該則記憶自身的 topic
  數做正規化——少了這步，長記憶會不分主題地壓過所有結果，那正是 startup
  選擇邏輯身上同一種長度偏差。

- **注入的記憶帶上 key。** startup 每列是約 150 字元的節錄，而記憶平均長得
  多，切點通常落在結論之前。key 現在會跟著 API 一路送到注入層，渲染成可用的
  handle，切掉的部分可以用 `recall_query` 撈回全文。footer 也改了措辭，
  明講這些是節錄，而不是只報「還有幾則可以搜」——後者讀起來像在說眼前這些
  是完整的。

- **extraction 靜默漏抽的偵測。** extraction 模型有時會把 `recall_save(...)`
  印成文字而不是真的呼叫工具：那次 run 會 exit 0、stderr 全空、什麼都沒寫
  進去，在遙測裡跟「這個 session 真的沒東西好存」長得一模一樣。wrapper 現在
  會數這種被印出來的呼叫語法，寫進新的 `recallSaveTextCount` 遙測欄位（只記
  次數，不留任何被比對到的內容），並在乾淨結束卻出現這種情況時於終端示警。

### 變更

- **`ccmem install-hooks` 現在會註冊三個 hook**，在 `SessionStart`、
  `SessionEnd` 之外多了 `UserPromptSubmit`。在既有安裝上重跑 install 會把它
  加進去。跟另外兩個不同，這個每次送出 prompt 都會跑——節制機制與關閉開關
  見 `hooks/README.md`。

## [0.5.6] — 2026-07-26

### 變更

- **`/health` 欄位 `sessionCount` 更名為 `mainSessionCount`** —— 這個值
  一直只計算 main session（排除 subagent session），舊名稱讀起來像
  sessions 表的總量，實際不是。若有 script 讀 `/health`，請更新欄位名。

### 新增

- **SessionEnd hook 的 harvest 決策記錄到 stderr** —— skip（resume /
  缺 session_id）與 harvest 啟動現在都會記錄 hook `reason`，事後可以
  聚合出 reason 分布來診斷 harvest 漏抓。先前 skip 完全靜默，漏抓無從查起。

## [0.5.5] — 2026-07-24

### 變更

- **Tier 0 啟動注入現在會輪替**（#71 Phase B）—— Tier 0 排序先前是純靜態，
  同樣三筆記憶每個 session 都佔據啟動注入的位置。現在以 injection_log
  subquery 作為第二排序鍵：confidence 降冪，其次最久未注入者優先
  （從未注入 = 最高優先），再以 created_at 降冪。

### 新增

- **`scripts/usefulness-report.sql`** —— topic 重疊分析（#71 S1），含資料
  品質閘門、重疊分布、各 source 細分、注入次數 top-10 記憶。

## [0.5.4] — 2026-07-23

### 新增

- **injection_log**（#71 Phase A）—— migration v25 新增 `injection_log` 表，
  記錄每次記憶 `touch()` 的 source（startup / query / recall_query /
  recall_context）與可選的 session_id，為 usefulness 歸因鋪路。
  SessionStart hook 現在會把 session_id 傳給 `/memory/startup`；
  sessionId 由 server 端正規化（空字串 → null）；INSERT OR IGNORE
  讓不存在的 memory ID 也能安全記錄。

## [0.5.3] — 2026-07-23

### 變更

- **Topic extraction 現在保留 CJK 字元** —— `normalizeTopicKey` 改用
  `\p{Script=Han}`（Unicode property escape）而非全部剝除非 ASCII 字元。
  中文詞彙如砍刀場、版本、驗證現在會出現在 knowledge map 的 topic key 中。
  內容抽取在中文標點和常用語法助詞（的/了/是/在）處切分，實現輕量分詞而無需
  外部依賴。CJK 停用詞約 32 個過濾雜訊；純漢字連續超過 6 字的段落跳過
  （由 FTS5 trigram 覆蓋）。生產驗證：CJK topic 從 0 升至 772 筆，
  總量僅增 1.09 倍。

### 修復

- **`rebuildKnowledgeMap` 漏掉 session-less 記憶** —— memory_topics 分支
  對 sessions 用 INNER JOIN，靜默丟棄所有 `recall_save` 記憶（佔總數 14%）。
  改用 LEFT JOIN + `COALESCE(s.project_id, m.project_id)` 回退。
- **`getMemoriesByTopics` 同樣有 INNER JOIN 缺口** —— topic 檢索現在與
  rebuild 路徑一致，session-less 記憶既被計入也可被查到。
  （PTA cross-source finding：Simplify 與 Security 獨立指出。）

### 升級指南

**僅限記憶內容含 CJK 文字的使用者**（中文、日文漢字、韓文漢字）。
純英文使用者無需任何動作，升級即完成。

新的 CJK 抽取器只影響**升級後**寫入的記憶。要為既有記憶補上 CJK topics，
升級後跑一次下面的指令。這一節的兩個指令在裝好的 npm 套件裡都跑不起來：
請 clone 這個 repo，切到你安裝的版本，跑過 `pnpm install` 再執行。

```sh
pnpm tsx scripts/backfill-memory-topics.ts
```

此腳本會跳過已有 topics 的記憶，不會自動重新抽取 CJK topics。如果你從
≤ 0.5.2 升級且想為舊記憶補 CJK topics，用以下指令（可重複執行，
重複的會被忽略）：

```sh
npx tsx -e "
  import {Database} from './src/core/database.js';
  import {extractTopicsFromContent} from './src/core/topic-extractor.js';
  const db = new Database(require('os').homedir()+'/.ccrecall/ccrecall.db');
  const mems = db.rawAll('SELECT id,content,project_id,session_id FROM memories');
  let n = 0;
  for (const m of mems) {
    const cjk = extractTopicsFromContent(m.content).filter(t => /\p{Script=Han}/u.test(t));
    if (!cjk.length) continue;
    const pid = m.project_id || '';
    if (!pid) continue;
    for (const t of cjk) {
      try { db.rawExec(\`INSERT OR IGNORE INTO memory_topics VALUES (\${m.id},'\${t}','\${pid}')\`); n++; } catch {}
    }
  }
  const projects = db.rawAll('SELECT id FROM projects');
  for (const p of projects) db.rebuildKnowledgeMap(p.id);
  console.log(n + ' CJK topic entries added');
  db.close();
"
```

## [0.5.2] — 2026-07-23

### 變更

- **Recall 排序改為 FTS 相關度與 confidence 乘法混合** ——
  `recall_query` 原本先按 effective confidence 排序、FTS rank 只當同分決勝；
  一筆新鮮但匹配鬆散的記憶可能排在老舊但精確匹配的前面。新公式
  `(-rank) * sqrt(EC)` 同時加權兩個訊號，文字匹配強的記憶即使衰減中等也能
  贏過匹配弱但新鮮的。API 回傳格式不變，排序更合理。

- **Half-life 在 4 次存取之後改為對數成長** —— 存取次數 1–4 的 half-life
  維持 14–35 天（與 v0.5.1 完全相同）。超過 4 次後，half-life 改走
  `7 + 7 · (min(k,4) + 2.5 · ln(1 + max(0, k−4)))` 而非一律封頂在 35 天。
  k=10 → ~69 天、k=50 → ~102 天、k=302 → ~135 天。常被存取的記憶衰減更慢，
  但不會變成永生。

- Age days 加 `MAX(0, ...)` 夾鉗，防止時鐘飄移或手動編輯造成的未來時間戳。

## [0.5.0] — 2026-07-16

砍刀場版本。2026-06-10 的全面體檢給出裁決，這一版負責執行：journal 管線
**史上零 promotion**（177 筆 pending = 死信佇列）、13 個 HTTP endpoint 有 8
個零 caller、整顆資料庫 65% 在養簿記表。死掉的東西這次一刀清完，breaking
一次付清。留下來的是真正在跑的管線：post-session extraction → keyed
memories → 啟動注入 / MCP recall。

### 移除（breaking）

- **Journal 管線整組** —— `session_journal` 表、`/journal/promote`、
  `/journal/pending`、`/journal/reject` 三個 endpoint、`ccmem promote` /
  `ccmem reject` CLI、decay sweep、以及 v0.3.0 的 trust 二層寫入路徑。
  自動 harvest 進審核佇列的設計從頭到尾沒換來一次 promotion；v0.4.1 的
  post-session extraction 直接寫入去重後的記憶，佇列早已失去存在理由。
- **規則 scorer 與 outcome harvester** —— `outcome-scorer.ts`、
  `outcome-extractor.ts`、summarizer 的 harvest 分支、
  `sessions.harvest_text`。它們都是為了餵 journal 而存在的。
- **`session_checkpoints`** 表與 `POST /session/checkpoint`（零 caller）。
- **`GET /metacognition/check`** —— knowledge map 本體還在，查詢面保留
  MCP `recall_context`。
- **`GET /lint/warnings`** 與 `lint.ts`（零 caller）。
- **`POST /memory/save`** —— MCP `recall_save` 直連資料庫寫入，HTTP 鏡像
  已無人使用。
- **`GET /memory/context`** —— 從第一天起就是回空欄位的 stub。

### 變更（breaking）

- **`POST /session/end`** 不再 harvest。現在只做一件事：確認剛結束的
  session 已被索引（miss 時觸發 rescue reindex——#55 修法鏈原封不動）。
  回應不再帶 `journalSaved` / `dryRun`。v0.4.x 的 SessionEnd hook 完全相容。
- **`GET /health`** 不再回報 `journalPendingCount`。
- **`message_uuids` 重建為雙 64-bit hash**（migration v24）。replay 去重
  登記表原本把 40 萬筆 UUID 以 36 字元 TEXT 存了三份 b-tree——73.6MB，
  佔全庫 65%。現在每個 uuid / session id 取 SHA-256 前 8 bytes 當
  signed integer；`uuid_hash` 直接作為 rowid，primary key 零成本。同一
  張表：17.3MB。40 萬筆的碰撞機率約 4×10⁻⁹，最壞後果是一則 replay 訊息
  被跳過——拿這個換 56MB，划算。

### 升級指南

Migration v24 首次啟動自動執行（單一 transaction；失敗自動 rollback 回
v23 原狀）。已用生產快照實測：40 萬筆約 1 秒，零遺失。兩個手動步驟：

1. **升級前**先快照資料庫（一行保險）：
   `cp ~/.ccrecall/ccrecall.db ~/.ccrecall/ccrecall.db.bak-v0.4.8`
2. **升級後**手動回收空間：
   `sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'`
   （實測 114MB → 42MB）。ccRecall 從不自動 VACUUM——大庫上會讓 daemon
   凍住數分鐘（v20 的教訓）。不跑也無害：SQLite 會重用釋出的 page，只是
   檔案不縮。

要降版的話，重裝 `@tznthou/ccrecall@0.4.8` 並還原備份——v24 schema 舊版
程式讀不懂。

## [0.4.8] — 2026-07-16

### 修復

- **Post-session extraction 靜默漏抽約每五場一場 session（`no-session-id`）** —
  extraction wrapper 用 `echo` 把 `/session/last` 的 JSON 回應接給 `jq`，而
  zsh 的 `echo` 預設會展開跳脫序列：session title 含 JSON 跳脫 `\n` 時（多行
  開場 prompt——全庫 21.5% 的 session 都是），JSON 在進 `jq` 前就被弄壞。
  parse error 被 `2>/dev/null` 吞掉、`session_id` 留空，extraction 就這樣跳過。
  佈防一週的 probe 收網結案：39 次 daemon 回應全是 HTTP 200 且 payload 正確，
  損壞完全發生在 client 端——先前的「daemon 404」推論也一併撤銷。wrapper 改用
  `printf '%s'` 逐 byte 原樣傳遞。注意 wrapper 位於 `scripts/`（由 shell rc
  source，不在 npm package 內）：pull 之後重開 shell 才會生效。(#63)
- **`/session/last` 可能回傳 subagent 而非剛結束的主 session** — subagent 的
  `sessions` row 可能短暫存在而 `subagent_sessions` 登記缺席（2026-07-13 生產
  環境實地拍到），此時 `NOT IN` 排除失效，端點回傳 `<parent>/agent-…`。wrapper
  的 UUID 檢查會擋掉這種形狀，結果是同樣的靜默跳過。`getLastSession` 現在直接
  以 id 形狀過濾——複合 id 絕不會是主 session——正確性不再依賴登記時序。JSONL
  已從磁碟消失的 archived rows 也一併排除。(#63)

### 文件

- 架構圖修正：MCP server 是直接以 WAL 模式開 SQLite，從來不在 HTTP API 後面。
  箭頭改為呼叫方向，watcher 與 extraction wrapper 進入圖中。新增 session
  生命週期時序圖，涵蓋頭尾兩個與時間賽跑的環節（啟動注入、session 後抽取），
  含 `notBefore` gate 與 subagent 過濾。(#63)

## [0.4.7] — 2026-07-05

### 修復

- **壓縮把同 session 的多筆記憶塌縮成一模一樣的重複內容** — 壓縮
  session-backed 記憶時，pipeline 會把內容改寫成所屬 session 的
  `summary_text`（L1）或 `intent_text`（L2）。但這份摘要描述的是*整場
  session*，當一個 session 產出多筆記憶時——post-session extraction 上線後
  這是常態（有記憶的 session 中 86% 超過一筆）——每筆 sibling 都被改寫成同
  一段 session 級文字。各自獨立的蒸餾事實塌縮成 byte-identical 副本，且壓
  縮是就地覆寫，原始內容從資料庫中無法復原（生產環境確認 7 個 session 共
  23 筆受害）。pipeline 現在只在該記憶是 session *唯一*一筆時才採用 session
  摘要；有 siblings 時改為各自截斷自己的內容，保持彼此可區分。來源
  transcript 還在的記憶，可對該 session 重跑 extraction 重建。

## [0.4.6] — 2026-07-04

### 修復

- **Session 剛結束時，post-session extraction 會跳過、甚至抽錯 session** —
  wrapper 在 session 關閉後數秒內查詢 `/session/last`，與 indexer 賽跑。這個
  race 有兩張臉：專案沒有其他已索引 session 時，端點回 404、extraction 直接
  跳過（修復前一週 `no-session-id` skip 佔比達 24%）；有舊 session 時，端點
  回的是「舊的那一個」——舊記憶被重複抽取，剛結束的 session 反而被靜默漏掉
  （telemetry 中找到 6 筆重複抽取）。`/session/last` 現在比照 `/session/end`
  既有做法，rescue reindex 後再重查一次；wrapper 也會帶上
  `notBefore=<啟動時刻>`，讓「啟動之前就結束」的 session 視同查無，而不是照
  樣回傳。過期判定錨在 `endedAt` 而非 `startedAt`，resume 的 session——舊的
  開始時間、新的訊息——不會被誤殺。兩個端點同時觸發的 rescue 會合流成一次
  indexer 執行，不再疊加全量掃描。

### 安全

- **箝制過遠未來的 `notBefore`** — 偽造的時間戳（如 `9999-01-01`）會讓所有
  session 永遠被判過期，每個請求都強制一次全量 reindex（本機 DoS 放大器：
  合流只擋並發、擋不了連續請求）。超出 60 秒時鐘偏移容忍的值一律忽略；
  wrapper 只會送出自己的啟動時刻。

## [0.4.5] — 2026-06-27

### 修復

- **Post-session extraction 把 Haiku 的雜散輸出印到 terminal** — Haiku 被要求
  不要產生任何文字（只有 `recall_save` tool call 帶結果），但小模型偶爾會印出
  雜散摘要，且可能漂移到不相關的語言——曾觀察到一份韓文報告。wrapper 原本透過
  `exec 3>&1` fd 操作把 Haiku 的 stdout 串流到 terminal；現在完全丟棄 stdout
  （`2>&1 1>/dev/null`），只顯示自己的狀態行。記憶從未受損——雜散輸出根本沒進
  到資料庫。

### 安全

- **stdout 不再寫入 log，stderr 脫敏範圍擴大。** 上述修復的中途版本曾把 stdout
  捕獲進 telemetry log；審查發現若模型複述 transcript 內容，session secret 可能
  繞過只認 `sk-ant-` 的脫敏而被留存，因此 stdout 改為丟棄而非記錄。stderr 脫敏
  也從 `sk-ant-` 擴大到涵蓋常見的 OpenAI（`sk-proj-`）、GitHub（`ghp_` /
  `github_pat_`）、AWS（`AKIA`）token 前綴。

## [0.4.4] — 2026-06-20

### 修復

- **Post-session extraction 誤報「Exceeded USD budget (0.1)」中止** —
  `--max-budget-usd` 以 API 等價成本為閘門，但未設 `ANTHROPIC_API_KEY` 時
  `claude -p` 走 Pro/Max 訂閱額度、不實際計費，該 flag 因此誤殺了已寫完記憶的
  run。budget cap 現在只在 API key 計費下套用（預設 `0.50`，可用
  `CCRECALL_EXTRACT_MAX_BUDGET_USD` 覆寫）。`claude -c` continue fallback——會載入
  完整 session、為常態零產出燒額度——改為 skip，並記錄 `reason`。

- **`extraction-prompt.md` 在 zsh 下從未被讀取** — `CCRECALL_SCRIPT_DIR` 以
  `BASH_SOURCE[0]` 解析，但在 zsh 下為空，於是 fallback 成 `$PWD`，prompt 檔案
  靜默地永遠找不到（改用內嵌 fallback prompt）。現在在 zsh 下改用 `%x` prompt
  expansion 解析。

### 安全

- 在 extraction stderr 寫入 telemetry log 前，redact 掉 `sk-ant-*` API key。
- 在 extraction prompt 標記 session transcript 為不可信資料，降低 prompt
  injection 驅動 `recall_save` 失控呼叫的風險。

### 變更

- Extraction stderr 現在捕獲進 telemetry log（valid JSONL），不再以 `2>/dev/null`
  丟棄。
- 每條存入的記憶現在帶有 origin session ID 以供溯源。

## [0.4.3] — 2026-06-17

### 修復

- **完整性監測誤報「FTS5 損壞」警報** — 週期性的 `PRAGMA integrity_check` 在 daemon
  長連線上執行，對健康的磁碟資料可能誤報「malformed inverted index for FTS5
  table」（external-content FTS5 在長連線下的暫態現象）。改為每次在全新的唯讀連線上
  檢查，消除誤報。磁碟資料全程確認健康。

## [0.4.2] — 2026-06-06

### 修復

- **Post-session extraction 在長 session 觸發「Prompt is too long」** — 以 JSONL
  text-only extraction 取代 `claude -c`（載入完整對話歷史）。只萃取 human 和
  assistant 的文字訊息（比原始 JSONL 小約 98%），消除任意長度 session 的 context
  溢出問題。包含 session ID 的 UUID 驗證、寬容 JSONL 解析（`fromjson?`）、UTF-8
  安全截斷。

- **Extraction agent 產出對話式輸出** — 強化 extraction prompt 宣告非互動 pipeline
  模式。Agent 現在只呼叫 `recall_save`，不再產生摘要、問題、或下一步建議等無人會閱讀
  的文字。

## [0.4.1] — 2026-06-05

### 新增

- **`recall_save` Key-based upsert** — 新增選填 `key` 參數（穩定的 hyphenated
  slug）。同一 `(projectId, key)` 再次存會更新而非重複建立。Upsert 重設 access
  count 和壓縮 metadata，讓更新後的內容重新進入 recall pool。Migration v23 加入
  `key` 欄位與 partial unique index。

- **`recall_save` 自動 topic extraction** — 每條存入的記憶自動產生
  `memory_topics` 條目（從 content 抽取）。Phase 3 跨專案 topic-intersecting
  檢索的前置條件。

- **`GET /session/last?cwd=...` endpoint** — 回傳指定專案路徑的最新 session
  metadata（sessionId、projectId、title、timestamps）。Post-session extraction
  wrapper 使用。

- **Post-session memory extraction pipeline** — 結構化 Haiku extraction prompt
  (`scripts/extraction-prompt.md`)，含 triage/extract 規則、scope 判定、key slug
  生成、sanitization 指令。Shell wrapper template (`scripts/post-session-extract.sh`)
  含 daemon health check、`/session/last` API 呼叫、jq telemetry logging。

- **跨專案記憶可見性（Tier 0）** — `getStartupMemories` 透過 topic intersection
  從其他專案 surface 記憶。若 Project B 的 `knowledge_map` 與 Project A 的記憶
  有共同 topic，該記憶會出現在 Project B 的 startup injection（最多 3 條，
  confidence ≥ 0.8 gate）。全域記憶（`project_id = NULL`）在 topic 匹配時也會
  出現。

- **`backfillMemoryTopics()` + `cleanOrphanedMemoryTopics()`** — 既有記憶的
  one-off 遷移用 database 方法。Backfill 從 content 抽取 topics；orphan cleanup
  清除指向已刪除記憶的 `memory_topics` 條目。One-off script：
  `scripts/backfill-memory-topics.ts`。

### 變更

- `recall_query` tool description 從「project-scoped long-term memory store」
  改為「user-scoped memory store with project-aware ranking」——反映跨專案可見性。

- `recall_save` tool description 更新跨專案引導：「Omit projectId for knowledge
  reusable across all projects」及 key slug 文件。

- `Memory` interface 及所有 SELECT 查詢現在包含 `key` 欄位。

- `getStartupMemories` Tier 1 現在傳入扣除 Tier 0 已用量後的 LIMIT，與 Tier 2
  一致。

## [0.4.0] — 2026-06-03

### 變更

- **SessionStart 預設策略從 `legacy` 切換為 `startup-v1`。**
  legacy 策略用專案名稱關鍵字做 FTS 比對，造成 echo chamber——同樣 4-5 條記憶每次
  session 都被撈出來。`startup-v1` 優先 surface 從未被讀取的冷記憶，再補填近期/高信心
  記憶，打破 echo chamber，讓被埋沒的知識浮出。新格式顯示 pointer hint（「N memories
  available — use recall_query to search more」）取代舊的「matched via project
  keyword」footer。Legacy 仍可透過 `CCRECALL_SESSION_START_STRATEGY=legacy` 使用。

- **`recall_save` tool description 重新定位為主要寫入路徑。**
  新增具體「何時該存」場景、self-contained 記憶撰寫指引（包含 WHY、用具體細節、避免
  代名詞），以及冷啟動引導（recall_query 結果為空時建議存下有價值的發現）。

- **`recall_query` tool description 新增 sufficiency hint。**
  結果稀疏時建議嘗試不同關鍵字或更具體的詞。

### 修正

- **全域記憶（project_id=NULL）現在納入 scoped startup 查詢。**
  （來自 [0.3.4] PR #44——首次隨本版部署。）

## [0.3.4] — 2026-05-24

### 修正

- **`recall_query` 跨所有 project 搜尋,而非只搜當前 project。** MCP
  `recall_query` tool 呼叫 `db.queryMemories(query, limit)` 時沒帶 `projectId`,
  走進無過濾分支 — 在 project A 查詢可能撈到 project B 的記憶。`recall_query`
  早於 `project_id` 機制(phase-4b),在 query handler 接上 scoping 時(phase-4c)
  被漏掉;`recall_context`、`recall_save`、HTTP `/memory/query` 都已正確 scoped。
  跨 project 可見性是開發初期就明確排除的 non-goal。修法:`recall_query` 現在接
  required `projectId`(對齊 `recall_context`),傳入 `db.queryMemories` 與
  `appendRecallTelemetry`(telemetry `projectId` 原本寫死 `null`,也一併修好
  per-project 分組)。Cross-project isolation 測試加在 `tests/mcp.test.ts`。

### 備註

- 此修正後跨 project 的「偶然命中」會消失,6/04 hit-rate window 的 cold-rate
  數字可能上升。先前 baseline 被這個 bug 虛高 — 修正後的數字才反映真實
  project-scoped 召回率,應如此判讀。
- `projectId` 由 client 提供(從 cwd 推導),跟其他 MCP tools 一致。是否改成
  server-side project binding 記錄在 #41,等未來威脅模型超出本機單機使用時再評估。

---

## [0.3.3] — 2026-05-22

### 修正

- **`recall_query` MCP path 漏 instrument telemetry。** v0.3.2 只在 HTTP
  `GET /memory/query` route 加 `appendRecallTelemetry`,沒同步加到 MCP
  `recall_query` tool handler(`src/mcp/tools.ts`)。大多數 client
  (Claude Code、Claude Desktop)是透過 MCP 而非直接 HTTP 連 daemon,所以
  telemetry log(`~/.ccrecall/recall-query.log.jsonl`)實際只記到 ship
  smoke-test 流量,正常 user 呼叫全被靜默丟掉。修法:`recallQueryHandler`
  現在會呼叫 `appendRecallTelemetry`,`hitCount = emittedIds.length`
  (post-budget,跟 HTTP 語意一致)、`projectId = null`(MCP schema 未帶
  project 參數)。Regression test 加在 `tests/mcp.test.ts`,用
  `CCRECALL_RECALL_TELEMETRY_PATH` 隔離 test log。

### 備註

- 在觀察 v0.3.2 7 天 hit-rate window 的人,原訂 5/28 deadline 應視為失效,
  從 v0.3.3 ship 日重新起算(新目標:6/04)。Bug 期內取得的樣本只反映
  HTTP-direct 流量,無法外推到母體 — 該期間推估的 cold-rate 數值不是
  v0.4.0 batch 決策的可靠證據。

---

## [0.3.2] — 2026-05-21

### 新增

- **`recall_query` telemetry,為 hit-rate 分析鋪基。** 每次 `GET /memory/query`
  呼叫現在會 append 一筆 JSONL 到 `~/.ccrecall/recall-query.log.jsonl`:
  truncate 過的 query(80 chars)、原始 `queryLen`、`hitCount`、`projectId`、
  `limit`、`maxTokens`。Append 失敗會被吞掉 — telemetry 絕不能影響 endpoint
  回應。兩個 opt-out 開關:`CCRECALL_RECALL_TELEMETRY_OFF=1` 關掉寫入;
  `CCRECALL_RECALL_TELEMETRY_PATH` 改寫 log 路徑(test 用,避免污染 host 真實 log)。

- **`scripts/recall-hit-rate-report.ts` 分析腳本。** 讀 telemetry log + 對照
  `memories` 表,把 zero-hit query 拆兩桶 — *literal mismatch*(keyword 出現在
  某筆 memory body 但 FTS5 沒抓到) vs *truly absent*(keyword 不存在任一
  memory)。輸出(markdown 或 `--json`):總數、hit rate、zero-hit 拆分、
  per-project 計數、query length 分布、每類最多 10 筆 sample。設計為 L0
  quick-fix 餵 v0.4.0 batch 排序:1 天 instrumentation + 7 天觀察 → 用實證
  決定 `#28` surfacing UX、`#15` tag first-class + Topic CJK、`#29` scorer
  epistemic 之間的優先序。

### 為什麼

Cold rate 訊號(116 筆 memories 96 筆從未召回,4 批重大事件落到 auto memory
而非 ccRecall DB)需要 evidence 基底才能決定 v0.4.0 batch 方向。本版純
instrumentation — 不動 scoring、schema、recall 行為 — 讓 7 天觀察期保持乾淨。

### 備註

- Privacy:query 字串 log 前 truncate 到 80 chars。`queryLen` 保留原長度可看
  長 query 分布。考慮過 hashing 但拒絕,因為 hashing 會阻擋拆分 literal
  mismatch / truly absent 所需的 substring 對照。
- 效能:`appendFileSync` 跑在 response path 上;E2E test 驗證 telemetry 開
  狀態下整段 round-trip 仍 < 100ms。
- 本版**不**翻 `CCRECALL_SESSION_START_STRATEGY` 預設值 — 等 metric 證據到位後
  跟 v0.4.0 一起出。

---

## [0.3.1] — 2026-05-13

### 修正

- **SessionStart hook keyword echo chamber。** 原本 `hooks/session-start.mjs`
  用 `projectNameFromCwd(cwd)` 當唯一 FTS5 keyword 打 `GET /memory/query`，
  導致只有 content 含專案名稱字串的記憶能 surface。Manual 寫的 atomic
  knowledge（沒提到專案名的）全 cold，user-prompt 殘片（含專案名的）
  反而每次 session start 都被 inject，`access_count` 累積成假象。線上 DB
  audit 證實訊號倒置：5/6 trust split 後 4 筆 manual `recall_save` 100%
  cold；9 筆 prompt 殘片（佔 corpus 7.6%）貢獻 45% 全部 access。修法：
  opt-in `CCRECALL_SESSION_START_STRATEGY=startup-v1` 把 hook 切到新的
  `GET /memory/startup` endpoint，走 3 階層 selection（cold project-scoped
  → recent-confidence fill → FTS fallback）。預設 strategy 維持 `legacy`
  不打擾 v0.3.0 觀察期。

- **Hook injection path 缺 token budget。** `GET /memory/query` 跟
  SessionStart hook 原本沒做 token cap，單筆長 memory 可能靜默吃掉幾千
  token 的 context。兩條路徑現在都收 optional `maxTokens`（`/memory/startup`
  預設 300），套 CJK-aware per-row truncation via 新增的 `applyRowBudget`
  helper，且 `memoryService.touch` 只動 budget-emitted rows，避免 dropped
  rows 污染 `access_count`。

### 新增

- **`GET /memory/startup?project=&limit=&maxTokens=&q=<fallback>`** —
  SessionStart-tier retrieval。project 必填。回 `{ memories, emittedIds,
  candidateCount, totalTokenEstimate, droppedCount, truncated, project, limit }`。
- **`Database.getStartupMemories(projectId, limit, fallbackKeyword?)`** —
  3 階層 selection helper，供想跳過 HTTP overhead 的 caller 使用。
- **`applyRowBudget(rows, maxTokens, perRowCharCap)`** 加進
  `src/core/token-budget.ts` — generic CJK-aware row budget helper，
  `/memory/query` 跟 `/memory/startup` 用同一份。
- **`CCRECALL_SESSION_START_STRATEGY` 環境變數** — `legacy`（預設）|
  `startup-v1` | `off`，控制 SessionStart hook 用哪條 retrieval 路徑。
- **Opt-in JSONL telemetry** 寫到 `~/.ccrecall/startup-recall.log.jsonl`，
  只在 `startup-v1` 啟用時寫（`CCRECALL_TELEMETRY=off` 可關）。每次 session
  start 紀錄 `{ ts, projectId, emittedIds, droppedCount }` — 足夠讓 7 天
  dogfood gate 量化 atomic knowledge surface 改善程度。

### 升級

不動 schema。既有 `~/.claude/settings.json` 裡的 hook 不必重裝；新 strategy
完全 opt-in via 環境變數。

---

## [0.3.0] — 2026-05-06

### ⚠️ Breaking — harvest 寫入路徑

Hook auto-harvester（`POST /session/end`）改寫到新建的 `session_journal`
表,不再寫 `memories`。Manual `recall_save` 不受影響——仍直寫 `memories`。
這是 issue #21（也是 issue #25 0/39 命中率底層根因）的架構修正:rule scorer
原本架在 persistence gate,實際位置應該是 trust grade。再補 regex 只會延後
下次撞牆。把 low-trust harvest 跟 high-trust memories 分開後,harvester 可以
廣捕候選,但 recall 結果保持乾淨。

`recall_query` / `recall_context` 結果不受 journal 影響——by design 它們只
讀 `memories`。

**Response 欄位改名**: `POST /session/end` 回 `journalSaved`(原 `memoriesSaved`)。
Hook 端不解析 response body,既裝 hook 不需重裝。

### 新增

- **Schema v22**: `session_journal` 表含 `(session_id, message_id, content,
  content_hash, score, reasons_json, status, expires_at, promoted_memory_id,
  project_id, created_at)`。`idx_journal_status` 與 `idx_journal_hash UNIQUE`
  支撐 sweep + idempotency。
- **`ccmem promote <id>`** — manual 升級到 memories。Atomic: saveMemory
  → saveMemoryTopics → rebuildKnowledgeMap → promoteJournalEntry。
  optional `--type`(預設 `discovery`)、`--confidence`(預設 `0.7`)。已 promoted
  回 409;不存在回 404。
- **`ccmem reject <id>`** — soft-delete,7 天 TTL via `expires_at`。decay sweep
  到期後清理。
- **`/health` endpoint** 加 `journalPendingCount`。surfacing pending queue 是
  user 發現可 promote 候選的方式——manual-only by design;auto-promote 會
  重蹈 threshold gate 覆轍。
- **Decay sweep** 在既有 `MaintenanceCoordinator` tick 內: rejected 過
  `expires_at` + pending 超過 30 天 → DELETE。promoted 留作 audit trail。
  memories 表不被碰(manual 寫入由 table 邊界自動 exempt)。

### 變更

- `summarizer.ts` 移除 `score >= KNOWLEDGE_THRESHOLD`(≥ 2)persistence gate。
  hard floor 保留: `noise` / `process-report` 仍 short-circuit(這些不論落
  到哪裡都不是 knowledge)。
- `buildMemoryFromSession` rename 為 `buildJournalCandidate`,return
  `JournalEntryInput` 含重新 score 後的 `score` + `reasonsJson` metadata。
  Score 在 journal 寫入時重算(<2KB 文字 regex,成本低),不需 v23 migration
  加 `harvest_score` 欄位。

### Migration

- v22 migration 在 daemon startup 自動跑。pre-check: `memories` 表必須存在
  (否則 dangle FK,throw 提示從 pre-v22 backup restore)。
- **升級前建議先 backup**:
  `cp ~/.ccrecall/ccrecall.db ~/.ccrecall/ccrecall.db.pre-v22.bak`
- 既有 memories rows 不變。v0.2.x 17 筆 `type='query'` 記憶不被搬到 journal
  ——凍結在原位,新 harvest 從現在開始寫 journal。

### 測試

- 跨 5 個 commit 加 +22 tests(schema target / journal DAO / trust boundary
  / promote+reject endpoints / sweep TTL / health 欄位)
- 535 → 557 tests passing。

### 首發觀察期

Plan-critic acceptance criteria:

| 天數 | 指標 | 通過閾值 | 不通過解讀 |
|---|---|---|---|
| 14 | journal 寫入總筆數 | ≥ 50 | 移除 gate 沒解到問題——上游 `pickLastSubstantialAssistant` 才是真根因 |
| 30 | manual promote 累計 | ≥ 3 | surfacing 不夠——啟動 issue #21 P2 規劃 |

追蹤: [issue #21](https://github.com/tznthou/ccRecall/issues/21)。

### 升級清單

- `pnpm install -g @tznthou/ccrecall@0.3.0`(或您慣用的安裝路徑)。
- 可選: 重啟前先 backup DB(見 Migration 段)。
- `launchctl kickstart -k gui/$UID/com.tznthou.ccrecall` 重啟 daemon,
  v22 migration 在第一次連線時跑。
- `curl http://127.0.0.1:7749/health` 驗 `version: "0.3.0"` 及新增的
  `journalPendingCount` 欄位。

---

## [0.2.7] — 2026-05-06

### 修正

- **`extractOutcome` 跳過 session 收尾報告**（PR #24）。Dogfood corpus audit（39 筆 v=2 committed/tested sessions）發現 100% sub-threshold,因為 `pickLastSubstantialAssistant` 抓到 session 收尾摘要報告（process meta）而非真實 implementation outcome。walk-back 迴圈改成 skip process-report,往前找前一段 substantial assistant text。`scoreKnowledgeBearing` 同步加 process-report short-circuit → score 0（defense in depth）。

### 新增

- `src/core/outcome-scorer.ts` export `isProcessReport(text)`,給 `outcome-extractor.ts` 用。`PROCESS_REPORT_RES` 用 `^` anchor,長文本 mid-text 提及不誤殺。Pattern 覆蓋繁中與英文 session 收尾標記、slash command 形式、冒號分隔標題,可選 markdown heading prefix 與 emoji（`💾🟢✅`）。
- `isProcessReport` 加 `PROCESS_REPORT_MAX_LEN = 5000` 長度閘門,防 regex 對 megabyte 尺寸 assistant text 做 linear scan（security: ReDoS prevention）。

### ⚠️ 已知限制——前置修補,不充分

這次修補解開 harvester 對真實 outcome 的視野（收尾報告不再屏蔽）,但**單獨無法把命中率拉到 0 之上**。Audit 顯示真實 implementation outcome 現在能到達 scorer,但仍 sub-threshold——5 類 rule scorer 的覆蓋缺口:

- 中文 commit confirmation（`Commit 6de0666 落地`）→ score 0
- `## 修復總結 / 完工總結` 表格 → score 1（偶中 decision-language）
- Phase milestone（`## Phase 1 完成 ✅ | Step | Commit |`）→ score 0

追蹤:[issue #25](https://github.com/tznthou/ccRecall/issues/25)。沿用 #23 的協議——3+ 條 corroborating 報告匯聚同一 category gap 才擴 anchor patterns。

### 測試

- +11 個新單元測試（8 個 process-report scorer cases + 2 個 extractor fallback cases + 1 個 oversized input length-gate test）。
- 測試數:524 → 535。

### 品質流水線

- ✅ Codex Review:1 Medium（slash/colon regex 缺口）+ 1 Low（`流程` alternation 太寬）→ 兩個都修。
- ⏭️ Simplify:4 個候選審完全部 ruled out（無真實簡化空間）。
- ✅ Security:1 Medium（ReDoS length gate）修;3 Low 依 gogo 行為覆寫不修。
- ✅ Final Verify:build / typecheck / lint / 535 tests 全綠。

### 升級清單

- `pnpm install -g @tznthou/ccrecall@0.2.7`（或您慣用的安裝路徑）。
- `launchctl kickstart -k gui/$UID/com.tznthou.ccrecall` 重啟 daemon。
- `curl http://127.0.0.1:7749/health` 驗 `version: "0.2.7"`。
- 本版無 schema migration。不需 DB backup。

---

## [0.2.6] — 2026-04-30

### 變更

- **Harvester 抓取來源由「first user prompt」翻為「outcome cluster」**（closes #18）。0.2.6 之前的 harvester 抓 user 第一句 prompt 標 `type='query'`——線上 audit（n=104）顯示 94% 雜訊、**自動 harvester 抓的 100 筆裡 0 筆是真實知識**;4 筆高品質寫入全來自 manual `recall_save`。新 pipeline 改抓 session 內最後一段 substantial assistant text,過 5 類規則式 scorer（decision-language / impl-facts / constraints / cause-effect / validation,門檻 ≥ 2）才寫入。

### 新增

- `src/core/outcome-extractor.ts`——挑出 session 內最後一段 substantial assistant text。`isSubstantial()` 三條 branch:長度 ≥ 200 chars、markdown 結構（header / fenced code / bullet / checkbox）、或過 scorer 門檻。
- `src/core/outcome-scorer.ts`——5 類 regex scorer,內建 noise short-circuit（`done` / `完成` / `ok` 等短 ack token 直接歸 0,避免被 weak signal 累計湊到門檻）。
- Schema migration **v21**:`sessions` 表加 `harvest_text TEXT` 欄。Idempotent ALTER TABLE,forward-only——既有 sessions 的 `harvest_text` 維持 NULL（by design）。
- `MAX_HARVEST_LEN = 2000` 截斷上限,寫入前 trim,對齊讀取端的 `<300 tokens per memory` 注入預算。

### ⚠️ 已知限制——英文覆蓋率

Scorer 的 pattern set 只在**繁中 session 上做過 corpus 實測**（維護者自己 dogfood 的 ccRecall DB):

- A 組:91 筆 noise sub-threshold(90/91 = 98.9%)
- B 組:50 筆 outcome session(49/50 sub-threshold = 98%)

每個 category 起手 1-3 個 anchor pattern 是 plan-time scaffolding。**英文 session 過門檻機率比 plan-target 60-80% skip rate 暗示的還低**——對純英文 user 來說,在 pattern 覆蓋擴充之前,harvester 寫進來的新記憶會比預期少。

追蹤:[issue #23](https://github.com/tznthou/ccRecall/issues/23)。如果觀察到英文 session 該抓的 outcome 沒被抓到,請去那條 issue 留 redacted 對話片段。當 3+ 條 report 收斂到同一 category 的 gap,我們會擴 anchor patterns 並用該 corpus 重做驗證,而不是靠猜。

### Migration notes

- Migration v21 是 **forward-only**。0.2.6 之前 indexed 的 sessions `harvest_text` 維持 NULL,不進新 harvest pipeline。Indexer 重 fire 只看 `mtime` 變化(`indexer.ts:95`),`SUMMARY_VERSION` 1→2 刻意不觸發歷史 sessions 全 reindex。
- 0.2.6 之前累積的 memories **保留**。另一個 cleanup release 會清掉 `[intent]` 前綴的舊雜訊(條件:`access_count = 0 AND type = 'query' AND content LIKE '[intent]%'`),配 backup table 跟 7 天觀察期。
- `buildMemoryFromSession` 嚴格 no-fallback contract:`harvestText` 為 NULL 時,`intentText` / `summaryText` / `outcomeStatus` 全部忽略,回 `null`,`/session/end` 回 `reason: 'session has no summary'`。

### 測試

- 34 條新 unit test 涵蓋 extractor(10)+ scorer(20)+ `tests/session-end.test.ts` 4 條 no-fallback contract test。
- 測試數:528 → 524(淨 -4;新增 34、刪掉 6 條 dead `collectToolEvidence` evidence test、其他併整)。
- 沒有為了通過測試軟化斷言——`session-end.test.ts` fixture 重寫的 commit message 寫清「sample session 換成 outcome cluster 是需求變更(issue #18 翻 source 後 invariant 翻轉),不是改測試符合實作」。

### 品質流水線

- **Codex review**(2 中修 1):M1 `isSubstantial()` 加 scorer fallback,讓短純文字 outcome(<200 chars 無 markdown)如「Root cause: x.ts:42. 495/495 tests pass.」不會在 scorer 之前就被 length gate 砍掉。M2(把 `hasCommitInvoked`/`filesTouched` 包進 `harvestText`)decline——minimal `{lastAssistantText}` payload 是 plan-critic round 2 刻意設計,避免結構化雜訊污染 FTS5 ranking。
- **Simplify**(7 中採 4):砍 dead `collectToolEvidence` + evidence tests(grep 全 src/ 無 downstream consumer);structural regex 改成 `ReadonlyArray<RegExp>` 對齊 codebase idiom;`IMPL_FACTS` 副檔名清單對齊 + 加 `\b`;trim 掉指向已移除 `isHarvestNoise` overlap 的過時 comment。3 條 decline:`harvester-filter.ts` orphan 出 scope、其餘 JSON.parse consolidation 是 pre-existing。
- **Security review**(Critical:0 High:0 Medium:2 Low:2):兩條 Medium 一處解——A10 `harvest_text` 寫入 DB 沒上限 + A09 dry-run `candidate.content` 在 response JSON 沒截斷,都靠 `MAX_HARVEST_LEN = 2000` cap 解掉。兩條 Low report 不修(gogo policy)。
- **Final verify**:build / typecheck / lint / 524 tests 全綠。

### 升版步驟

```bash
# 1. Migration v21 之前先備份(建議——Code Protection Protocol)
cp ~/.ccrecall/ccrecall.db ~/.ccrecall/ccrecall.db.pre-issue18.$(date +%Y%m%d).bak

# 2. 安裝 0.2.6
npm i -g @tznthou/ccrecall@0.2.6

# 3. 重啟 daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 4. 驗證版本 + integrity
curl -s http://127.0.0.1:7749/health | jq .
# 期望:version="0.2.6"、lastIntegrityCheckOk=true
# (sessions 表多了 harvest_text 欄,既有 row 為 NULL by design)

# 5. 7 天觀察期後手動清 backup
rm ~/.ccrecall/ccrecall.db.pre-issue18.*.bak
```

Closes [#18](https://github.com/tznthou/ccRecall/issues/18)。追蹤限制:[#23](https://github.com/tznthou/ccRecall/issues/23)。

---

## [0.2.5] — 2026-04-29

### 修正

- **長 uptime daemon 的 WAL 檔無界增長**（issue #11）。`runIndexer` 現在會以 `PRAGMA wal_checkpoint(TRUNCATE)` 收尾——這是唯一一個會把 WAL 檔在磁碟上實際縮回 0 bytes 的 checkpoint 模式。先前 WAL 會在 SQLite 兩次 passive auto-checkpoint 之間累積到接近主檔大小——issue #11 證據顯示 8.4 小時 uptime 撐到 624 MB。PASSIVE / FULL 模式被排除：它們只把 frame 標記為可重用，磁碟檔大小不變，看 `du` 的 operator 會以為 fix 沒生效。

### 動機

ccRecall 跑 22.9 小時 uptime 在真實 workload 下，WAL sidecar 累到 6.8 MB——數字小但上限無界，issue #11 那次 624 MB 的觀察證明上限實際就是主檔大小。我們評估三種做法選一：

| 方案 | 真縮磁碟檔 | 阻塞 reader | 結論 |
|------|----------|-----------|------|
| 調 `wal_autocheckpoint` 閾值 | 否（passive） | 否 | 解不了 disk 可見的成長 |
| 背景 timer | 是 | 短暫 stall | 多了 timer 生命週期跟 race surface |
| **Batch 結束 TRUNCATE** | **是** | **batch 結束時很安全** | 選這個 |

Indexer batch 結束沒併發 indexer 寫入、HTTP query 讀都是毫秒級，stall 影響可忽略。萬一有 long-running reader 撐住 snapshot 超過 `busy_timeout`，SQLite 回 `busy=1`，下次 batch 自然再試——`console.warn` 把這個狀況打出來給 operator 知道。

### 為什麼不只在 SIGTERM 加 checkpoint

原本草稿的 quick-fix 是「SIGTERM handler 加 `wal_checkpoint(TRUNCATE)`」。隔離復現實驗證實 `db.close()` 已經觸發 SQLite last-connection truncate（200 sessions 寫入 → close → WAL 4.1 MB → 0 bytes），所以 SIGTERM hook 是 redundant，而且不能解 issue #11 真正關心的「daemon 跑期間累積」。

### 測試

- `tests/wal-checkpoint.test.ts` 新增 3 條測試：method 自身行為（200 sessions 寫入 → TRUNCATE → 0 bytes）、空 WAL 上 idempotent、indexer 整合（50 sessions batch → `runIndexer` 跑完 WAL = 0）。
- 測試數：492 → 495。

### 品質流水線

- Codex review（1 Medium 修了）：`busy=1` 被吞掉沒 log，現在會 `console.warn`「`[indexer] WAL checkpoint busy — readers held snapshot; deferred to next batch`」。
- Simplifier（2 處精簡）：拿掉不會走到的 nullish fallback（`PRAGMA wal_checkpoint` 的 contract 保證一定回一 row）、多餘的 comment 收緊。
- Security review：C:0 H:0 M:0 L:2——兩個 Low 都是 log message 診斷精度議題，依 gogo 規則不修。
- Final verify：build / typecheck / lint / 495 tests 全綠。

### 升級清單

```bash
# 1. 安裝 0.2.5
npm i -g @tznthou/ccrecall@0.2.5

# 2. 重啟 daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. 驗證
curl -s http://127.0.0.1:7749/health | jq .version
# 預期: "0.2.5"

# 4. 下一次 indexer batch 跑完後看 WAL
ls -lah ~/.ccrecall/ccrecall.db-wal
# 預期：通常 0 bytes（或近 0，如果 checkpoint 那當下剛好有 reader 在 hold snapshot）
```

Closes [#11](https://github.com/tznthou/ccRecall/issues/11)。

---

## [0.2.4] — 2026-04-28

### 新增

- **英文進度殼 / 控制指令噪音規則**——加進 `isProgressShell()`。0.2.3 的 noise filter slash command 是 language-neutral 沒問題，但 progress shell 跟反思 pattern 都只擋中文——英文使用者會把 0.2.3 砍掉的 25-30% 噪音原樣帶回來。新的 `ENGLISH_PROGRESS_RES` 列表涵蓋 `status?` / `any progress?` / `what's next` / `where are we` / `are we done yet?` / `continue` / `keep going` / `proceed` / `done?` / `all good?` 跟 case-insensitive 變體。所有 pattern 都 `^...$` anchor，帶具體技術名詞的詢問（例：`what's next on the roadmap`、`continue with the auth refactor`）仍會被保留。Closes #17。

### 動機

0.2.3 的 audit corpus（n=89）全是中文 prompts。filter 設計上是針對手上的 live data 測過，但設計本身把 dataset bias 寫進規則裡——progress 跟 reflection 都做成中文專屬，英文使用者完全裸奔。Slash command 本來就跨語言，但 `status?` / `continue` / `where are we` 跟中文「確認進度」「繼續」是同一類對話操控殼——短、反覆、零知識價值。

### 不做的部分

- **英文 reflection pattern 故意不加**。`did we just X` 跟 `didn't we just Y` 對「純推測」跟「具體詢問」（例：`did we just commit the migration?`）兩個語意都會 match，誤殺風險高。0.2.3 砍掉中文 `^我們剛剛` 是同一個陷阱——英文沒有像中文 `^我們剛是不是` 那樣 high-signal 的純推測 subset 可以 anchor，安全做法是英文 reflection 全保留。
- 其他 CJK 語言（日文 進捗、韓文 진행）——等真實使用者出現再擴 vocab。

### 測試

- `tests/harvester-filter.test.ts` 新增 5 條測試覆蓋英文殼正向命中、case-insensitive、false-positive guard（具體 topic 後綴不擋）、英文 reflection 故意不擋的設計決策。
- 測試數：487 → 492。

### 升級清單

```bash
# 1. 安裝 0.2.4
npm i -g @tznthou/ccrecall@0.2.4

# 2. 重啟 daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. 驗證
curl -s http://127.0.0.1:7749/health | jq .version
# 預期: "0.2.4"
```

---

## [0.2.3] — 2026-04-28

### 新增

- **Harvest 噪音過濾器**（`isHarvestNoise()`，`src/core/harvester-filter.ts`）。Hook auto-harvest 寫進 memories table 之前會先擋掉對話操控類噪音：純 slash 指令（`/clear`、`/model`、`/compact`）、純中文進度查詢殼（`繼續我們的進度`、`確認我們現在的進度`、`這個專案進度如何?`）、推測式自我反思開頭（`我們剛是不是 …`）。誤殺防護：slash 跟 progress 偵測都有 30 字短文本上限，帶具體技術細節的 audit query 仍會被保留；reflection 只留 `^我們剛是不是` 一條 high-signal pattern，所以「我們剛剛 github 沒有發 tag ？」這種具體 issue 詢問還是會進去。
- **新增 `'query'` MemoryType**——加進 union、MCP `MEMORY_TYPES` enum、HTTP `VALID_MEMORY_TYPES` set。Hook 抓進來的記憶從此一律標 `type='query'`，不再看 session outcome——prompt 本身就是查詢，不是 decision 也不是 discovery，就算這次 session 真的 commit 了也一樣。`decision` / `discovery` / `feedback` / `preference` / `pattern` 留給 `recall_save` 手動寫入用。

### 變更

- **`buildMemoryFromSession()` 不再用 outcome 推 memory type**。outcome（`committed` / `tested` / `null`）仍驅動 `confidence`（0.9 / 0.8 / 0.7——確定度的訊號是真的），但把 outcome 直接當分類依據的設計，會把每一個有 commit 的 session 都硬塞成 `decision`，即使 prompt 只是查進度殼。

### 移除

- `inferMemoryType()`——sole caller 已砍，不是 public API。

### 動機

線上 DB audit 顯示 hook 抓的記憶有 84% 從未被 recall。往下看底層 entries 才知道真正的成本：純 `/clear`、`/model` 指令、反覆的「確認進度」殼、對話反思——全都當 `discovery` 或 `decision` 級記憶寫進去。Topic 系統（89 筆 memory 對應 1,767 條 memory↔topic link，平均每筆 19.9 個 topic）進一步把 top-topic 命中率推到 80% 以上，因為噪音記憶都灌到 `docs`、`bug-fix`、`testing` 這些通用英文 `topic_key`——跟整個 corpus 撞同一組 tag。新 filter 對線上 89 筆既有資料 dry-run，flagged 23 筆（25.8%）為噪音——幾乎正好就是底部四分位的 recall cohort。剩下的全標 `query` 切開「user 在時點 T 問了 X」跟「我們學到了 Y」這兩件事，未來在 `recall_query` 加一層 filter 就能 opt out「query 當記憶回」。既有 89 筆不做 backfill——歷史記錄保留原 type，audit history 不動。

### 測試

- `tests/harvester-filter.test.ts` 12 條新測試（slash / progress / reflection / fallback / false-positive guard）+ `tests/session-end.test.ts` 加 2 條 integration case 覆蓋噪音 skip 跟 audit-query 保留。
- 測試數：475 → 487。

### 升級清單

```bash
# 1. 安裝 0.2.3
npm i -g @tznthou/ccrecall@0.2.3

# 2. 重啟 daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. 驗證
curl -s http://127.0.0.1:7749/health | jq .version
# 預期: "0.2.3"
```

---

## [0.2.2] — 2026-04-27

### 修復

- **CJK case 5：LIKE fallback 改用 per-token AND**。短 token fallback（query 任一 whitespace-split token 不到 3 字元時觸發；trigram tokenizer 對 <3 字元 token 沒辦法 index，所以走 LIKE）本來把整個 raw query 包成 `%...%`——AND 語義被吃掉、變成 substring match：`queryMemories('UI 記憶')` 只會命中文檔字面上 `UI` 後面緊跟一個空格再接 `記憶` 的連續字串。混合中英查詢（最常見的 query 形狀——`UI 記憶`、`DB 查詢`、`API 路由`、`CI 流程`）只要兩個 token 中間隔著別的字就 silent false negative——使用者完全不知道自己漏抓。修正後 fallback 改 split on whitespace、對每個 token 各跑一次 LIKE 再 AND 起來；`searchSessionsFallback` 在每個 token 內仍保留跨 5 個 FTS 欄位的 OR。純單 token 的短查詢（`記憶`、`UI` 自己）退化成原本的 single-LIKE，行為不變。

### 安全

- **LIKE fallback token 數上限 20**，防 SQL prepare 階段資源爆炸。沒這個 cap 的話，呼叫端可以丟 `'a b c d e ...'` 一萬個 token，要嘛把同步 `prepare()` 卡到 event loop stall，要嘛撞到 `SQLITE_MAX_VARIABLE_NUMBER`（`queryMemoriesFallback` 每 token 1 個 bind param，`searchSessionsFallback` 每 token 5 個）。20 對任何真實 search query 都很夠。對應 OWASP A10（例外狀況處理失當，資源消耗無上限）和 AI 漏洞 #5（缺少輸入驗證）。

### 動機

#13 追蹤的 5 個 deferred CJK edge case 全部本機重現過，**Case 5 對使用者衝擊最大**——recall 出現 silent false negative，沒有任何訊號讓使用者知道漏抓——而且也是唯一不用做 ingest re-index 就能修的。Case 1（全形標點切斷 trigram）/ Case 2（NFC ↔ NFD divergence）/ Case 4（半形 ↔ 全形片假名）需要在 ingest 和 query 兩端都做 NFKC normalization，先擱著等儲存治理收斂。Case 3（trigram tokenizer 下的 snippet 邊界）純 UX 問題，繼續 deferred。

### 測試

- 9 個新測試，分布 `tests/memories.test.ts`（7）和 `tests/database.test.ts`（2）——單 token 行為不變、混合中英 AND、token 順序無關、whitespace normalize、wildcard escape、DoS token-cap 防護。
- 測試數：463 → 472。

### 升級清單

```bash
# 1. 安裝 0.2.2
npm i -g @tznthou/ccrecall@0.2.2

# 2. 重啟 daemon
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. 驗證
curl -s http://127.0.0.1:7749/health | jq .version
# 預期: "0.2.2"
```

---

## [0.2.1] — 2026-04-25

### 新增

- **Runtime `PRAGMA integrity_check` 監測器** ——啟動 daemon 時跑一次、之後每 6 小時自動跑一次的 SQLite 健康檢查。專門抓 write-path bug 留下的沈默 index / FTS / B-tree drift——這類異常沒人跑 REINDEX 之前通常不會浮出來。使用的 pragma 是純唯讀的，在 live WAL DB 上跑不會和 reader / writer 爭搶。`setInterval` 的 timer 加了 `unref`，monitor 不會阻止 event loop 結束；正常關閉路徑走 `coordinator.stop()`。
- **`/health` 新增 `lastIntegrityCheckAt` 和 `lastIntegrityCheckOk`** 兩個欄位 ——讓 liveness probe 拿得到最近一次 tick 的 ISO 時間戳和通過與否。完整的 drift 輸出（多行 `PRAGMA integrity_check` 結果）另寫到 `~/.ccrecall/integrity-alerts/integrity-check-<timestamp>.log`，不塞進 cache ——`/health` 保持輕量 liveness 訊號的定位，不兼任鑑識紀錄存放處。
- **單飛排程（single-flight）** ——6 小時 interval 觸發時若上一輪還沒跑完，新呼叫直接丟棄，不和還在跑的 pragma 競速。

### 動機

2026-04-24 一次 ad-hoc 的 `PRAGMA integrity_check` 抓到沈默 index drift（`idx_memories_access` 漏了 row 48）——這個 drift 熬過了完整 `VACUUM`，最後靠手動 `REINDEX` 才修掉。這一版是**偵測層**：不會阻止 drift 發生，但把沈默 drift 的最長時間壓到 6 小時。抓到時，alert log 會明確叮嚀**先快照 DB**（`cp ~/.ccrecall/ccrecall.db ~/ccrecall-drift-snapshot.db`）**再**跑任何修復，保留鑑識狀態給後續分析。

### 文件

- 架構文件 / CLAUDE.md 註明 integrity monitor 在治理層的角色（偵測層；Tier 0/1 的 root-cause 工作還在後頭）。
- 記憶類型文件釐清 liveness 資料（`/health` cache）和鑑識紀錄（磁碟上的 alert files）的分野。

### 測試

- `tests/integrity-monitor.test.ts`（145 行）涵蓋 start/stop 生命週期、single-flight 防護、注入 clock 驗 timer cadence、`/health` 表面、alert file 格式、以及 live WAL DB 的唯讀保證。
- 測試數：451 → 463。

### 升級清單

```bash
# 1. 安裝 0.2.1
npm i -g @tznthou/ccrecall@0.2.1

# 2. 重啟 daemon 讓它吃到新 build
launchctl kickstart -k gui/$(id -u)/com.tznthou.ccrecall

# 3. 驗證 monitor 有在跑
curl -s http://127.0.0.1:7749/health | jq '{lastIntegrityCheckAt, lastIntegrityCheckOk}'
# 預期：最近時間戳 + "lastIntegrityCheckOk": true
```

如果 `lastIntegrityCheckOk` 出現 `false`，先去 `~/.ccrecall/integrity-alerts/` 看完整 forensic 輸出再決定修復動作。

---

## [0.2.0] — 2026-04-21

### 破壞性變更

- **移除四張 messages 系列舊表** ——`messages`、`message_content`、`message_archive`、`messages_fts`（含它們的 FTS5 triggers 與 indexes）全砍掉。這些表是當初從 ccRewind 抽核心模組時帶進來的基因遺留；內部 audit 確認砍了零功能損失。記憶 recall、session 摘要、memories_fts / sessions_fts 的 FTS、harvest 流程一切不動——這些路徑全都走 `memories_fts` / `sessions_fts` / `sessions.summary_text`，從來沒碰 messages 系列。
- **移除 `Database` 公開 method**：`getMessages`、`getMessageContext`、`search`、`getSessionTokenStats`，以及對應型別 `Message`、`MessageContext`、`SearchPage`、`SearchResult`、`SearchScope`、`SessionTokenStats`。全專案 grep 確認 production 零 caller（hooks / MCP tools / HTTP routes 都沒用），它們只是被自家 test 撐著沒清的死碼。
- **Schema 升到 v20。**

### 使用者影響

**功能零影響** ——recall 行為完全一樣。差別在磁碟：一個健康的 ccRecall 跑兩週累積到 ~700 MB 的 DB，在 `sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'` 回收空間後會縮到個位數 MB。長期儲存曲線從每年 ~95 GB 降到十年 ~2 GB。

### Migration

- **首次啟動 daemon 自動跑**。v19 → v20 在單一 SQLite transaction 內完成：
  1. 執行前 `copyFileSync(dbPath, dbPath + '.pre-v20.bak')`——快照起來，避免 non-SQL 類故障（磁碟滿、segfault、WAL 壞軌）把資料孤立。SQL 層錯誤本來就有 transaction auto-rollback 蓋到。
  2. 建 `message_uuids (uuid PK, session_id REFERENCES sessions ON DELETE CASCADE)` + `idx_message_uuids_session`。
  3. 從 `messages` 回填，**依 session 年齡排序**（舊 session 在 replay 時擁有共享 uuid 的 ownership——和原本 dedup 語意一致）。
  4. 驗 `COUNT(DISTINCT uuid) FROM messages` = `COUNT(*) FROM message_uuids`。不等即 throw 附清楚錯誤訊息；transaction rollback，DB 停在 v19，backup 檔在磁碟上。
  5. 依相依順序砍四表 + triggers。
- **Migration 後的 auto-`VACUUM` 拿掉**。成熟的 ~700 MB DB 上它會讓 daemon 啟動卡數分鐘。VACUUM 改為 user-driven：`sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'`（先停 daemon——`ccmem uninstall-daemon` 或 `launchctl stop com.tznthou.ccrecall`）。
- 在 Database constructor 加 **`PRAGMA busy_timeout = 5000`**，避免並行 reader（例如使用者另開 `sqlite3` CLI）讓 daemon 吃 SQLITE_BUSY 崩掉。

### 新增

- **`ccmem cleanup --orphans`** CLI ——列出 `session_id` 指向已不存在 session row 的 memories（test fixture、手動 `DELETE FROM sessions`、partial-index race 會留下這種）。預設是**唯讀 dry-run** ——純 SELECT，可與 live daemon 並存。加 `--yes` 在 stdin 確認後於單一 transaction 內刪除。`--reconcile` 是 opt-in，會先跑完整 indexer pass（DB 疑似 stale 時才用）；這是寫入路徑，跑前必須先停 daemon 避免 SQLite writer 爭用。手動 memory（`session_id IS NULL`）完全不動。
- **`message_uuids` lookup 表** ——舊 messages 架構唯一存活的部分。`indexSession()` 寫 `{uuid, session_id}` 進去；`getExistingUuids()` 從這裡查 resumed-session replay dedup。表很小：一筆 uuid 一筆 row，不含 content，session_id FK ON DELETE CASCADE。

### 移除

- `search()` 移除後失去呼叫者的 private helpers——`fts5QuoteIfNeeded`、`likePattern`、`hasShortToken`、`VALID_OUTCOMES`、`parseOutcomeStatus`——**保留**，因為 `searchSessions()` 還在用。
- `deleteSubagentSession()` 拿掉顯式 `DELETE FROM messages`；現在靠 `sessions` 的 FK cascade 自動清 `message_uuids` 跟 `session_files`。

### 測試

- 刪 `tests/fts5-cjk.test.ts`（測 `db.search()`，現已不存在）。
- 刪 `tests/migration-v19.test.ts` ——其斷言驗的是 v20 馬上會 discard 的 schema 狀態，coverage 合進新的 `tests/migration-v20.test.ts`，後者跑：
  - 新 DB 狀態（v20 表存在、四舊表消失、`schema_version` 有 row 20、sessions → message_uuids 的 FK CASCADE）。
  - v19 → v20 升級 happy path（把新 DB rewind 回模擬 v19、seed messages、reopen、驗 backup 檔 + message_uuids 回填 + 舊表被砍）。
  - 回填順序語意（較舊的 session 擁有共享 uuid）。
  - 負路徑 abort（回填 count 不等直接 throw、transaction rollback、backup 還在）。
- 重寫 `tests/database.test.ts` / `tests/indexer.test.ts` 的 `indexSession` / `archiveStaleSessionsExcept` 斷言，改為檢查 `message_uuids` + `session.messageCount`，不再看 message content。
- 測試數：477 → 451（砍了 31 個針對已移除 code 的斷言；新增 11 個 v20 migration + cleanup CLI 測試）。

### 升級清單

```bash
# 1. 停 daemon
ccmem uninstall-daemon   # 或 launchctl stop com.tznthou.ccrecall

# 2. 安裝 0.2.0
npm i -g @tznthou/ccrecall@0.2.0

# 3. 啟動——首啟跑 migration，backup 會建在 DB 旁邊
ccmem install-daemon
tail -f ~/.ccrecall/daemon.log   # 看到 "Pre-v20 backup created at ..." 就是通過

# 4. 回收磁碟（選用，但建議）
launchctl stop com.tznthou.ccrecall
sqlite3 ~/.ccrecall/ccrecall.db 'VACUUM'
launchctl start com.tznthou.ccrecall

# 5. 確認沒問題後刪掉 backup
rm ~/.ccrecall/ccrecall.db.pre-v20.bak
```

---

## [0.1.7] — 2026-04-20

### 新增

- **`recall_query` / `recall_context` 加上 token budget** ([#12](https://github.com/tznthou/ccRecall/issues/12))——公開文件寫 recall 每次呼叫 `<300 tokens`，但實作直接把每筆命中的 `m.content` 全吐出，沒有任何 cap。一筆長敘事記憶就能讓 recall 呼叫漲到 1500+ tokens 而使用者毫無感覺。
  - 新增 `src/core/token-budget.ts`——CJK-aware 的 token 估算器（CJK 字 ≈ 1 token，Latin 字 ≈ 0.3 token），外加 code-point 安全的 `truncateToChars`。
  - Per-row 字元 cap（預設 150 chars，超過加 ellipsis），避免單一長記憶壟斷 output。
  - 總 output budget（預設 300 tokens），超過會在尾端補 `(... +N more memories truncated)` trailer——截斷永遠可見，不做靜默丟棄。
  - 兩個 MCP tool schema 都加 optional `maxTokens`（正整數，上限 2000）；不傳就守住公開合約，caller 有需要再自行提高。
  - `docs/tutorial.md` 跟 `docs/tutorial_zh.md` 把描述從硬上限改成「預設 ~300 tokens，可透過 `maxTokens` 調整」。

### 修正

- **`touch()` 會更新到被 budget 砍掉的 memory** ——加上 budget 截斷後，`recall_query` / `recall_context` 還是把 DB 全查詢結果都當成「surfaced」標記，等於把 caller 根本沒看到的記憶也延壽，長期會扭曲 decay / compression 決策。改成 `formatMemories` 跟 `formatContextResult` 回傳 `{ text, emittedIds }`，handler 只 touch 真的 emit 出去的那些。這是流水線跑 Codex adversarial review 當場抓到的。
- **Budget 漏算 header 跟 trailer** ——初版只算 memory row 的 token，trailer、blank line、以及 `formatContextResult` 動態產生的 markdown header（`# Relevant memories`、`## Topic: …`、`## FTS fallback`）都沒計，常見情境仍會超標。改成每個 header 用 `approximateTokens()` 實算，並預留 `TRAILER_RESERVE_TOKENS = 20` 給 trailer 跟 unmatched note。

### 備註

- #12 把 `maxTokens` 做成 soft target 不做 server-side hard cap。Codex 提出 MCP schema 欄位會讓 model-controlled caller 繞過 300 上限——這是設計取捨：schema description 明寫預設守住 `<300`，需要放寬時 opt-in，彈性優先。hard cap 屬另一個設計議題，不算 #12 的 bug。
- 總共新增 22 個測試（18 個 `token-budget.test.ts` + 4 個 MCP integration case），全專案 477 個測試通過。

---

## [0.1.6] — 2026-04-19

### 修正

- **CJK 查詢在 FTS5 永遠 0 筆結果** ([#10](https://github.com/tznthou/ccRecall/issues/10))——`unicode61` tokenizer 會把中日韓每個字都切成一個 token，比 FTS5 的最小匹配長度（通常 3）還短，所以繁體中文、日文、韓文關鍵字查下去永遠沒命中。使用者拿中文詞打 `recall_query` 只會拿到靜默的 0 row。
  - 把 3 張 FTS5 表（`memories_fts`、`sessions_fts`、`messages_fts`）的 tokenizer 從 `unicode61` 改成 `trigram`。
  - 任何含 < 3 字元 token 的查詢都走 LIKE fallback——順便修掉 `UI`、`DB`、`CI`、`PR` 這類 2 字元 Latin 縮寫原本也遇到的相同問題。
  - Migration **v19** 在單一 transaction 內 rebuild 三張 FTS 表（`DROP + CREATE + INSERT SELECT`）。實測在 587 MB / 109K 訊息的 DB 上約 1 秒完成（比 plan 預估的 30 秒快 30 倍）。

### 變更

- **`queryMemories` ORDER BY 調整** ——primary 從 `rank` 換成 `EFFECTIVE_CONFIDENCE DESC`，`rank` 降為 tiebreaker。trigram tokenizer 下 BM25 在短文本 ranking 不穩，而 decay 語意（記憶有壽命）本來就該是記憶的主要排序依據。

### 內部

- Codex adversarial review 抓到原 plan 的 blind spot：最初的 fallback gate 只 check CJK，但 trigram 對任何 < 3 字元的 token 都會 miss，跟語言無關。把 `containsCJK()` 改成 `hasShortToken()`，順手砍掉沒人用到的 CJK utility。
- 455 個測試通過（baseline 433 + 新增 22：15 個 FTS5 CJK regression + 7 個 migration v19 schema/backfill）。

---

## [0.1.5] — 2026-04-18

### 變更

- **MCP tool descriptions 明文讓位給 Claude Code auto memory** ([#9](https://github.com/tznthou/ccRecall/issues/9))——這版之前，每個 tool 的 description 都寫類似「當 user 提到過去的工作時使用」，跟 auto memory 的範圍完全重疊。結果 Claude 看哪邊的指令更具體就走哪邊（auto memory 透過 CLAUDE.md 有明確指示），`recall_query` / `recall_save` 幾乎被晾著沒用。
  - `recall_query`：「USE ONLY AFTER checking auto memory first」
  - `recall_context`：同樣明文讓位 + 加上「topic vs FTS」的判斷指引
  - `recall_save`：「RARELY USED MANUALLY — SessionEnd hook auto-harvests each session」
  - 兩份 README 新增 `## ccRecall vs auto memory` section，用表格說清楚分工。

### 安全強化

- **`install-hooks` tmp 檔的 mode 改成 0o600 [M01]** ——`writeFileSync` 原本靠預設的 `0o666 & ~umask`，在 atomic rename 之前 tmp `settings.json` 短暫世界可讀。release pipeline 的安全檢查抓到。

### 文件

- `docs/research/ai-long-term-memory-design.md` 裡提到私有工具的地方改寫成功能性描述，公開可安裝的工具（`Serena MCP` 等）保留原名。

---

## [0.1.4] — 2026-04-18

### 修正

- **`ccmem --version` / `-v` / `version`** ([#7](https://github.com/tznthou/ccRecall/issues/7))——以前會 fall through 到 `startDaemon()`，如果 LaunchAgent 在跑就 `EADDRINUSE` 炸掉，在新機器上則卡在 indexing。改成印版號後 exit。
- **`install-hooks` backup 檔名格式** ([#8](https://github.com/tznthou/ccRecall/issues/8))——從 epoch millis（`settings.json.bak-1776509587711`）換成 ISO-8601-ish（`settings.json.bak-2026-04-18T18-50-00-123`），可排序、Windows 可用、毫秒精度。
  - 第一版修法砍掉了毫秒精度。Codex 自動 review 當場抓出：同一秒內跑兩次 `install-hooks` 會用同一個 backup 檔名，等於靜默覆寫使用者唯一一份 `settings.json`。當版內修掉，regression test 把格式鎖住。

### 文件

- `docs/research/` 目錄公開——三份 research note（`ccrecall-for-kids`、`ai-long-term-memory-design`、`ccrewind-memory-service-architecture`）從私有 `.claude/` 搬出來。tutorial 的 "Going Deeper" link 終於能在 GitHub 上打開了。
- 新增 `docs/launchd_zh.md`，跟英文版 LaunchAgent 指南對應。
- 修掉 README 裡 ccRewind URL 的 typo（`github.com/user` → `github.com/tznthou`）。

---

## [0.1.3] — 2026-04-18

### 修正

- **`package.json` engines 語法** ([#1](https://github.com/tznthou/ccRecall/issues/1))——原本用逗號分隔，npm install 每次都噴 EBADENGINE 警告。改成 spec 規定的空白分隔。
- **`/health` 回報真實套件版號** ([#2](https://github.com/tznthou/ccRecall/issues/2))——之前 hardcode 成 `0.1.0`。
- **`/health` 回報 active SQLite path** ([#3](https://github.com/tznthou/ccRecall/issues/3))——之前是空字串。
- **`ccmem install-daemon` 真的驗證啟動** ([#4](https://github.com/tznthou/ccRecall/issues/4))——跑完會 poll launchctl 拿 PID，打一發 `/health` probe，印出三種狀態之一（running / crashed / indexing）。取代原本甩鍋給使用者「請用 launchctl list 驗證」。

### 新增

- **`ccmem install-hooks` / `ccmem uninstall-hooks`** ([#5](https://github.com/tznthou/ccRecall/issues/5))——自動配置 Claude Code 的 SessionStart / SessionEnd hook 到 `~/.claude/settings.json`，取代原本要手動算 `npm root -g` 再改 JSON 的繁瑣流程。
- **Tutorial 新增 "How It Runs in the Background" section** ([#6](https://github.com/tznthou/ccRecall/issues/6))——解釋 daemon / watcher / 10 分鐘 backstop / hook 的關係，讓使用者不用再問「我要定期手動重掃嗎」。

### 內部

- 第一次走完整 `tag push → OIDC → npm publish` pipeline 上架。
  - `publish.yml` 釘 Node 24——Node 22 / npm 10 會讓 npm 當前的 Trusted Publishing handshake 靜默失敗，npm 回一個誤導性的 `404 Not Found`。
  - `package.json` 必須 declare `repository.url` 精確對應 GitHub repo——npm 會用這個欄位驗 signed provenance bundle，不一致就回 `422 Unprocessable Entity`。
- 新增 37 個測試（28 個 `install-hooks`、6 個 daemon verify、3 個 `/health`）。總計 433 個測試通過，跨 27 個檔案。

---

## [0.1.1] — 2026-04-18

**第一個公開 release。**

### 修正

- **Fresh clone 測試綠了** ——`pnpm.onlyBuiltDependencies` 讓 `better-sqlite3` 跟 `esbuild` 在 install 時自動 build。之前 pnpm v10 會跳過 native binding build 導致 247 個測試掛掉。這版是第一次 `git clone && pnpm install && pnpm test` 能走到 396/396 全綠。

### 變更

- **完整 vendor Contributor Covenant v2.1** ——取代短版 stub，Code of Conduct 可獨立閱讀、離線可看。

### 狀態

Phase 1–4 完成：parser、資料層、MCP tools、metacognition（knowledge map）、遺忘曲線壓縮、JSONL watcher、macOS LaunchAgent daemon。跨 session 記憶召回在真實 Claude Code session 實測驗過。

---

## [0.1.0]

內部 baseline——未發到 npm。

Phase 1–4 實作完成：396 個測試通過，採 Apache-2.0 授權，repo 於 2026-04-18 公開。
