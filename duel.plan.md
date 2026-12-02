# duel.plan.md — 1v1 對戰模式（取代主持台遊戲）

> 狀態：已完成（2026-12-01）。實作演進為 2–4 人多人對戰＋即時排行榜（MAX_PLAYERS_DUEL=4）。
> 修訂 2（2026-12-02 已完成）：獨立作答跑道＋6 位數字對戰碼（見下方「修訂 2」）。
> 題庫審查佇列（2026-12-02 已完成）：quiz-issues.json（336 項 AI 審查）匯入 admin
>   「題庫審查」分頁（op=issues-import/list/act/bulk；question_overrides
>   bank=guoqing_triage）；審查卡顯示現行答案／建議修正／說明／來源連結；
>   套用＝以基底選項定位建議正解寫入 guoqing 覆寫層（不在選項中則擋下並提示改用題庫編輯）；
>   略過＝標記保留；「套用全部高信心修正」批次；進程內 toast 回饋。
>   連帶修正：build-bank 選項與答案清除「|殘片」（如「重量|上都」→「重量」）、
>   選項去重、答案候選以｜與 | 分隔比對（3231 題全數對上、0 殘片）。
> 題庫重建（2026-12-02 已完成）：scripts/build-bank.js——Quiz Helper 匯出
>   （quiz-database 答案鍵＋quiz-distractors 選項）→ 重產 competition/guoqing.js
>   （3231 題、去重、含；複合答案視單一選項、｜候選比對）；重跑即可隨時更新全站題庫。
>   覆寫清理：admin 題庫分頁「清除舊覆寫…」按鈕（op=override-cleanup，預設保留
>   2026-12-02 12:00 HKT 之後者；僅作用 bank=guoqing，回報不受影響）。
> 題庫單一來源（2026-12-02 已完成）：GET /api/bank——guoqing 種子＋question_overrides
>   （Supabase）伺服器端合併＋fold 去重，邊緣快取 s-maxage 300、
>   進程內 60s；競賽模擬與多人對戰改抓此端點（檔案＋覆寫層保留為後備）；
>   測試 tests/bank-api.test.js（11 斷言）。
> 修訂 4（2026-12-02 已完成）：就緒制＋固定節奏＋行動版平衡——
>   就緒制：加入後各按「就緒」（q_index=-1 標記列，零 schema 變更），全員就緒自動開跑；
>   節奏：作答窗 spq（預設 5s）＋FEEDBACK_MS 2000 顯示對/錯要點（vchip 必現：
>   ✓ 答對+X／✗ 答錯／✗ 時間到）；小寬限 ≤600ms；答題回應附 prefetch 下一題（本地推進）；
>   進度改細長整條進度條（取代圓點）；行動版排行榜化為單行橫向膠囊列；
>   排行榜超越動畫（名次變動 rise 金脈衝／drop 暗脈衝，prevRanks 比較）；
>   測試 86 斷言；瀏覽器驗證：就緒流程、chip 61ms、cooldown 2027ms、超越動畫兩端觸發。
> 題目回報（2026-12-02 已完成，單人模式）：競賽頁每題「題目有誤？回報」→ 表單
>   （正確答案＋原因＋來源證據）→ POST /api/admin?op=question-report（公開、限速）→
>   question_overrides bank=guoqing_report（與題庫覆寫層分隔；每題最新一則）；
>   管理後台新增「題目回報」分頁（列表＋刪除）。
> 修訂 3b（2026-12-02 已完成）：節奏——FEEDBACK_MS 600＋SETTLE_MS 300（題間冷卻 ≈0.9s，
>   實測 935/1002ms）；回饋只以按鍵變色表達（綠/紅選擇＋金章正解），移除獨立分數要點條；
>   結果停留期間 200ms 快速輪詢。
> 修訂 3（2026-12-02 已完成）：單人模式機制——
>   逾時自動跳題（deriveRun 時序行走：未答題過窗+grace 即 0 分結算、連擊重設、自動前進）；
>   結果停留 FEEDBACK_MS 1000＋渲染緩衝 SETTLE_MS 1000 鏈式推進（下一題計時窗自此起才開，
>   客�端有完整作答時間——修正「答對 0 分」：窗內答對必得 400–1000）；
>   計時誠實化：question payload 附 startedAt/acceptsUntil，進度條由窗起點起畫、
>   顯示已用秒數；回饋改單人式（按鍵綠/紅＋正解金章＋要點條，不再整頁切換）；
>   結果停留期間 300ms 快速輪詢（消除 1s 量化延遲）；預設秒／題 15。
>   測試：74 斷言；瀏覽器驗證：即答 1000、逾時跳題、時間到回饋、誠實計時、跑完成結算。

## 修訂 2：獨立跑道（self-paced runs）＋ 6 位數對戰碼

需求：
1. 各玩家自行作答、互不等待；兩人同時答對同一題各自計分（不再是共享 q_index 的全場推進）。
2. 排行榜顯示各人「當前題號」（做到第幾題）。
3. 計分：每題 base 上限 1000（即答）、最後一刻答對 400；連擊倍率照舊乘在 base 之上。
4. 修掉終局畫面每秒重繪造成的「隨機刷新」；跑完成後重載頁面＝新 session（清 sessionStorage，不再回到舊結果頁）。
5. 對戰碼由文字 seed 改為 6 位數字（建立時自動生成、重抽、撞碼換碼）。

設計（零 schema 變更；已探測線上 DB：answers 有 created_at、players 無額外欄位）：
- 每人跑道由自身 answers 鏈式推導：current q_index = 該玩家 answers 數（必須逐題作答才前進）。
  - q0 窗 = games.q_started_at 起；q_i 窗 = 前一題 answer.created_at + FEEDBACK_MS(1600) 起，長 spq。
  - 窗內答對：base = 400 + 600×(剩餘/窗長)；逾窗仍可作答但 0 分（必須作答才前進 → 無需逾時列）。
  - 連擊倍率 = min(1 + 0.1×之前連對數, 2)，乘於 base。
- games.status：lobby → question（開跑）→ ended（所有人完成，或全域期限 q_started_at + 題數×(spq+FEEDBACK+寬限)+緩衝）。
- state 回應改為「我的視角」階段：lobby / question / feedback（剛作答的結果＋正解，FEEDBACK_MS 內）/ finished（我跑完：即時 standings＋逐題回顧）。
- 排行榜列：名次、姓名、分數、當前題號 Qx/total（完成→✓）、連擊。
- 對戰碼：client randomSeed() 生成 6 位數；create/join 驗證 /^\d{6}$/；pin=碼本身；seededQuestions 以碼為 seed。
- 前端：作答回應即時渲染 feedback（不等 1s 輪詢）；beat 結束後立即 poll 下一題；finished 進入即清
  sessionStorage（K_PIN/K_ID/K_SEED）→ 重載落回加入頁；finished/lobby 畫面只增量更新，杜绝動畫重播假象。

> UI 修訂（2026-12-02）：改名「多人對戰」；對戰碼改為自動生成（不可自訂，撞碼自動換新碼重試）；
> 選項改用 A–D 字母章、對戰碼票券樣式、排行榜獎牌名次、主要行動光環；計時條改 scaleX（免重排）。
> 測試：node tests/duel-api.test.js（66 斷言）；瀏覽器雙分頁全流程已驗證。


## Goal
Replace the host-based multiplayer game with a live, host-less 1v1 duel:
- One shared code ("seed") — creator types a seed + settings (題數, 秒/題 default 5s); joiner types the same seed
- Both players answer the same seeded question set simultaneously; server-authoritative timing
- Scoring: correct = 100 × (time left ÷ window) × streak multiplier (×1.1 per consecutive correct, cap ×2); wrong = 0
- Live opponent score/answered indicator during the question; reveal after both answer or timeout; winner screen

## Reuse (no new Supabase tables)
- games (pin, status lobby|question|reveal|ended, q_index, q_started_at, q_ends_at, questions jsonb, count, time_limit, bank)
- players (id, game_id, pin, name, score) — max 2
- answers (game_id, player_id, q_index, option, correct, points)
- lib/game-util.js (rateLimit, UUID_RE, sanitizeQuestion, fetchGame + guarded advance)
- play/index.html dark-theatre v5.2 CSS — views rebuilt

## API: api/duel.js (single function, op-dispatched — keeps Vercel function count low)
- POST op=create {seed, name, count, spq, questions[]} → pin = 100000 + fnv1a(seed)%900000;
  exists&!ended → 409; exists&ended → 409 (seed burnt); insert game (bank="duel") + creator player row
- POST op=join {seed, name} → lookup by pin; lobby only; max 2; unique name
- POST op=start {pin, player} → lobby + 2 players → status=question, q_index=0, q_started_at=now, q_ends_at=now+spq
- GET op=state&pin&player → guarded auto-advance: question timeout → reveal (q_ends_at=now);
  reveal end (q_ends_at+REVEAL_MS) → next question or ended. Question phase never leaks the correct option.
  Question payload includes opponent {name, score, answered} for live progress.
- POST op=answer {pin, player, index, option} → grace = min(2000, 20% window);
  streak = consecutive correct before this q; multiplier = min(1 + 0.1×streak, 2);
  points = correct ? round(100 × remaining/window × multiplier) : 0;
  when both answered → guarded PATCH status=reveal, q_ends_at=now (early reveal)
- Constants: REVEAL_MS = 2600; count 1–50; spq 3–30s

## Frontend: play/index.html rebuild (keep v5.2 design CSS)
- Join view: 建立對戰 (name, seed, 題數, 秒/題) | 加入對戰 (name, seed); localStorage remembers name
- Waiting room: seed, settings, players (poll 1s; either can start at 2/2)
- Question: timer bar (drains by endsAt), options A–D, my score + streak, opponent card (live score + answered dot)
- Reveal: correct highlight, my points, both scores
- Ended: winner banner + per-question review (both picks) + 新對戰 / 離開
- Client never scores locally; renders from server timestamps + `now` offset

## Scrap
- api/game/*.js (6 functions), host/ folder, admin 遊戲記錄 tab (button/section/JS)
- Add 1v1 對戰 link in competition lobby (discovery path)

## Verification
- node --check all touched JS
- api/duel.js: in-memory fake of sb() (games/players/answers) → scripted full match:
  create → join×2 → start → answers (streak math, timeout, early reveal) → auto-advance → ended;
  plus double-advance race guard test
- play page: browser test with mocked fetch driving both roles (two tabs)
- grep dead references to /host, /api/game
