# duel.plan.md — 1v1 對戰模式（取代主持台遊戲）

> 狀態：已完成（2026-12-01）。實作演進為 2–4 人多人對戰＋即時排行榜（MAX_PLAYERS_DUEL=4）。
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
