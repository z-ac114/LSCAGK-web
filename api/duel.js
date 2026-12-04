// /api/duel — 多人對戰（無主持台；單一函數，依 op 分派）
//   POST ?op=create  {code, name, count, spq, questions[]} — 以 6 位數對戰碼建立對戰房（建立者即玩家）
//   POST ?op=join    {code, name}                — 以同一對戰碼加入（最多 8 人）
//   POST ?op=start   {pin, player}               — 2 人到齊後任一人開跑
//   GET  ?op=state&pin=&player=                  — 輪詢；回傳「我的視角」階段（見下）
//   POST ?op=answer  {pin, player, index, option}
//
// 獨立跑道（修訂 2）：各玩家自行作答、互不等待；兩人答對同一題各自計分。
//   每人當前題號 = 其 answers 數（須逐題作答才前進）；題目時間窗鏈式推導：
//   q0 窗 = games.q_started_at 起；q_i 窗 = 前一題 answer.created_at + FEEDBACK_MS 起，長 spq。
//   窗內答對 base = 400 + 600 × (剩餘 ÷ 窗長)（即答 1000、最後一刻 400）；逾窗寬限內仍 400，
//   超出寬限（min(2000, 20% 窗長)）0 分；連擊倍率 min(1 + 0.1×連對, 2) 乘於 base。
// 我的視角階段：lobby → question → feedback（剛作答的結果，FEEDBACK_MS）→ question …
//   → finished（我跑完成：即時 standings＋逐題回顧）。全部玩家完成或逾全域期限 → games.status=ended。
// 安全：question 階段絕不回傳正確答案；全部速率限制；對戰碼只在建立時給定（6 位數字）。
"use strict";
const { readBody, json, serviceHeaders, sb, UUID_RE } = require("../lib/admin-util");
const { fetchGame, rateLimit, sanitizeQuestion } = require("../lib/game-util");

const FEEDBACK_MS = 2000;        // 作答／逾時後的結果停留——固定 2 秒顯示對／錯
const LATE_ACCEPT_MS = 800;      // 作答 POST 與自動逾時結算賽跑時的寬限：按下瞬間即計分
const FIRST_SETTLE_MS = 1000;    // 首題時間窗的進場緩衝（輪詢渲染延遲補償；其後鏈式不再加）
const MAX_PLAYERS_DUEL = 8;
const MIN_PLAYERS_START = 2;
const MIN_COUNT = 1, MAX_COUNT = 50;
const MIN_SPQ = 3, MAX_SPQ = 30; // 秒／題（作答時間；預設 5）

/* ---------- 對戰碼：6 位數字 ---------- */
function validCode(code) {
  const s = String(code || "").trim();
  return /^[0-9]{6}$/.test(s) ? s : null;
}

/* ---------- 共用 ---------- */
async function getPlayers(gameId) {
  const r = await sb("/rest/v1/players?select=id,name,score&game_id=eq." + gameId + "&order=id.asc&limit=16", { headers: serviceHeaders() });
  return r.ok ? JSON.parse(await r.text()) : [];
}

async function getAllAnswers(gameId) {
  // q_index >= 0：排除就緒標記列（q_index = -1）
  const r = await sb("/rest/v1/answers?select=player_id,q_index,option,correct,points,created_at&game_id=eq." + gameId + "&q_index=gte.0&order=q_index.asc&limit=1000", { headers: serviceHeaders() });
  const rows = r.ok ? JSON.parse(await r.text()) : [];
  return Array.isArray(rows) ? rows.filter((a) => a && a.q_index >= 0) : []; // 防禦：就緒標記不入跑道
}

/* 就緒標記（大廳）：每人一列 q_index = -1；全員就緒即自動開跑 */
async function getReadyIds(gameId) {
  const r = await sb("/rest/v1/answers?select=player_id&q_index=eq.-1&game_id=eq." + gameId + "&limit=16", { headers: serviceHeaders() });
  const rows = r.ok ? JSON.parse(await r.text()) : [];
  return new Set(rows.map((x) => x.player_id));
}

/* 依全部作答紀錄，導出「單一玩家」的跑道狀態（單人模式機制）：
   逐題推進；未作答且逾窗（+grace）→ 該題以 0 分結算並自動跳題；
   每題解算後經 FEEDBACK_MS 即開下一題的計時窗（客戶端以 prefetch 本地推進，零延遲）。
   回傳 { idx, phase: question|feedback|done, windowStart, windowEnd, acceptEnd,
          resolvedAt, lastRow, streak, timeout } */
function deriveRun(game, rows, now) {
  const spqMs = game.time_limit * 1000;
  const grace = graceMs(game);
  const beat = FEEDBACK_MS;
  const sorted = rows.slice().sort((a, b) => a.q_index - b.q_index);
  let idx = 0, ri = 0, streak = 0;
  let t = Date.parse(game.q_started_at) + FIRST_SETTLE_MS; // 首題計時窗起點（留進場緩衝）
  while (idx < game.count) {
    const acceptEnd = t + spqMs + grace;
    const row = sorted[ri] && sorted[ri].q_index === idx ? sorted[ri] : null;
    if (row) {
      const a = Math.min(answerMs(row, acceptEnd), acceptEnd);
      if (now < a + beat) {
        return {
          idx, phase: "feedback", windowStart: t, resolvedAt: a, lastRow: row,
          streak: row.correct ? streak + 1 : 0, timeout: false
        };
      }
      streak = row.correct ? streak + 1 : 0;
      t = a + FEEDBACK_MS; idx++; ri++; // 無 settle：客戶端以 prefetch 本地推進
      continue;
    }
    if (now >= acceptEnd) {
      if (now < acceptEnd + beat) {
        return { idx, phase: "feedback", windowStart: t, resolvedAt: acceptEnd, lastRow: null, streak: 0, timeout: true };
      }
      streak = 0; // 逾時中斷連擊
      t = acceptEnd + FEEDBACK_MS; idx++;
      continue;
    }
    return { idx, phase: "question", windowStart: t, windowEnd: t + spqMs, acceptEnd, streak, lastRow: null };
  }
  return { idx: game.count, phase: "done", streak };
}

/* 連擊倍率：本題之前已連對 n 題 → 倍率 min(1 + 0.1n, 2) */
function streakMultiplier(streakBefore) {
  return Math.min(1 + 0.1 * Math.max(0, streakBefore), 2);
}

/* 寬限：僅補償網絡延遲的小緩衝（上限 600ms）；計時與節奏以 spq 為準 */
function graceMs(game) {
  return Math.min(600, game.time_limit * 100);
}

/* answer.created_at → ms（保險：缺值或壞值時退回後備時間，避免 NaN 擴散成 500） */
function answerMs(row, fallbackMs) {
  const t = Date.parse(row && row.created_at);
  return Number.isFinite(t) ? t : fallbackMs;
}

/* 條件式推進：只在遊戲仍處於預期 (status, q_index) 時套用，避免多個輪詢同時寫入 */
async function guardedAdvance(pin, expectStatus, expectQIndex, patch) {
  const filter = "/rest/v1/games?pin=eq." + pin + "&status=eq." + expectStatus + "&q_index=eq." + expectQIndex;
  const r = await sb(filter, {
    method: "PATCH",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify(patch)
  });
  if (!r.ok) return null;
  const rows = JSON.parse(await r.text());
  return Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
}

/* 全域期限：開跑後所有跑道的理論上限（首題進場緩衝＋每題 計時窗+寬限+結果停留）＋緩衝 */
function runDeadline(game) {
  return Date.parse(game.q_started_at) + FIRST_SETTLE_MS + game.count * (game.time_limit * 1000 + graceMs(game) + FEEDBACK_MS) + 15000;
}

/* prefetch：下一題預覽（含其時間窗；絕不洩漏正解）——客戶端本地推進、零延遲 */
function nextPreview(game, idx, startMs) {
  if (idx >= game.count) return null;
  const q = (game.questions || [])[idx];
  if (!q) return null;
  return {
    index: idx,
    q: q.q,
    options: q.options,
    startedAt: new Date(startMs).toISOString(),
    endsAt: new Date(startMs + game.time_limit * 1000).toISOString(),
    acceptsUntil: new Date(startMs + game.time_limit * 1000 + graceMs(game)).toISOString()
  };
}

/* ---------- op=create ---------- */
async function handleCreate(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 10, 60000, "duel:create")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const code = validCode(body.code);
  const name = String(body.name || "").trim().slice(0, 16);
  const count = Math.max(MIN_COUNT, Math.min(MAX_COUNT, Number(body.count) || 10));
  const spq = Math.max(MIN_SPQ, Math.min(MAX_SPQ, Number(body.spq) || 5));
  if (!code) { json(res, 400, { error: "對戰碼必須是 6 位數字。" }); return; }
  if (!name) { json(res, 400, { error: "請輸入名字。" }); return; }
  const qs = (Array.isArray(body.questions) ? body.questions.map(sanitizeQuestion) : []);
  if (qs.length !== count || qs.some((q) => !q)) {
    json(res, 400, { error: "題目資料無效，請重新建立。" });
    return;
  }

  const existing = await fetchGame(code);
  if (existing) { json(res, 409, { error: "此對戰碼已有對戰（進行中或已結束），請重抽一個新碼。" }); return; }

  const ins = await sb("/rest/v1/games", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({
      pin: code, bank: "duel", count, time_limit: spq,
      status: "lobby", q_index: 0, questions: qs
    })
  });
  const t = await ins.text();
  if (!ins.ok) { json(res, 502, { error: "建立失敗：" + t.slice(0, 150) }); return; }
  let gameRows = [];
  try { gameRows = JSON.parse(t); } catch (e) {}
  const game = gameRows[0];
  if (!game) { json(res, 502, { error: "建立失敗。" }); return; }

  const pr = await sb("/rest/v1/players", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({ game_id: game.id, pin: code, name })
  });
  const pt = await pr.text();
  if (!pr.ok) { json(res, 502, { error: "加入失敗：" + pt.slice(0, 150) }); return; }
  let prow = [];
  try { prow = JSON.parse(pt); } catch (e) {}
  json(res, 200, { pin: code, playerId: prow[0] && prow[0].id });
}

/* ---------- op=join ---------- */
async function handleJoin(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 60, 60000, "duel:join")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const code = validCode(body.code);
  const name = String(body.name || "").trim().slice(0, 16);
  if (!code) { json(res, 400, { error: "對戰碼必須是 6 位數字。" }); return; }
  if (!name) { json(res, 400, { error: "請輸入名字。" }); return; }

  const game = await fetchGame(code);
  if (!game) { json(res, 404, { error: "找不到此對戰碼，請向對方確認。" }); return; }
  if (game.status !== "lobby") { json(res, 400, { error: "對戰已開始或已結束，未能加入。" }); return; }

  const players = await getPlayers(game.id);
  if (players.length >= MAX_PLAYERS_DUEL) { json(res, 400, { error: "對戰已滿（" + MAX_PLAYERS_DUEL + " 人）。" }); return; }
  if (players.some((p) => String(p.name).toLowerCase() === name.toLowerCase())) {
    json(res, 400, { error: "此名字已被對方使用，請換一個。" });
    return;
  }

  const ins = await sb("/rest/v1/players", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({ game_id: game.id, pin: code, name })
  });
  const t = await ins.text();
  if (!ins.ok) { json(res, 502, { error: "加入失敗：" + t.slice(0, 150) }); return; }
  let prow = [];
  try { prow = JSON.parse(t); } catch (e) {}
  json(res, 200, { pin: code, playerId: prow[0] && prow[0].id });
}

/* ---------- op=ready（大廳就緒；全員就緒自動開跑） ---------- */
async function handleReady(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 60, 60000, "duel:ready")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const pin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
  const playerId = String(body.player || "");
  if (!UUID_RE.test(playerId)) { json(res, 400, { error: "無效的玩家。" }); return; }
  const game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰。" }); return; }
  if (game.status !== "lobby") { json(res, 200, { ok: true, already: true }); return; }

  const players = await getPlayers(game.id);
  const me = players.find((p) => p.id === playerId);
  if (!me) { json(res, 400, { error: "你不是此對戰的玩家。" }); return; }

  // 就緒標記：q_index = -1 的 answers 列（每人一列；重複 → 409 → already）
  const ins = await sb("/rest/v1/answers", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({ game_id: game.id, player_id: playerId, q_index: -1, option: 0, correct: false, points: 0 })
  });
  if (!ins.ok) {
    const t = await ins.text();
    if (!(ins.status === 409 || /duplicate|conflict/i.test(t))) { json(res, 502, { error: "就緒失敗：" + t.slice(0, 150) }); return; }
  }

  // 全員（≥2 人）就緒 → 條件式開跑（多個就緒請求競爭安全）
  const readyIds = await getReadyIds(game.id);
  const playersNow = await getPlayers(game.id);
  const allReady = playersNow.length >= MIN_PLAYERS_START && playersNow.every((p) => readyIds.has(p.id));
  if (!allReady) { json(res, 200, { ok: true, started: false, readyCount: readyIds.size }); return; }

  const now = Date.now();
  const deadline = runDeadline(Object.assign({}, game, { q_started_at: new Date(now).toISOString() }));
  const updated = await guardedAdvance(pin, "lobby", 0, {
    status: "question", q_index: 0,
    q_started_at: new Date(now).toISOString(),
    q_ends_at: new Date(deadline).toISOString()
  });
  json(res, 200, { ok: true, started: !!updated });
}

/* ---------- op=state ---------- */
async function handleState(req, res, url) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 2400, 60000, "duel:state")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const pin = String(url.searchParams.get("pin") || "").replace(/\D/g, "").slice(0, 6);
  const player = String(url.searchParams.get("player") || "");
  const game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰碼。" }); return; }

  const nowIso = new Date().toISOString();
  const now = Date.now();

  if (game.status === "lobby") {
    const players = await getPlayers(game.id);
    const readyIds = await getReadyIds(game.id);
    json(res, 200, {
      status: "lobby", now: nowIso, total: game.count, spq: game.time_limit,
      players: players.map((p) => ({ name: p.name, ready: readyIds.has(p.id), isMe: player === p.id })),
      meReady: readyIds.has(player),
      allReady: players.length >= MIN_PLAYERS_START && players.every((p) => readyIds.has(p.id)),
      maxPlayers: MAX_PLAYERS_DUEL
    });
    return;
  }

  const players = await getPlayers(game.id);
  const allAnswers = await getAllAnswers(game.id);
  const rowsBy = {};
  allAnswers.forEach((a) => { (rowsBy[a.player_id] = rowsBy[a.player_id] || []).push(a); });
  const runs = {};
  players.forEach((p) => { runs[p.id] = deriveRun(game, rowsBy[p.id] || [], now); });

  /* 結算：全員完成或逾全域期限 → ended（條件式 PATCH，多輪詢競爭安全） */
  let gameEnded = game.status === "ended";
  if (!gameEnded) {
    const allDone = players.length > 0 && players.every((p) => runs[p.id].phase === "done");
    if (allDone || now >= runDeadline(game)) {
      await guardedAdvance(pin, "question", game.q_index || 0, { status: "ended" });
      game.status = "ended";
      gameEnded = true;
    }
  }

  const me = player && UUID_RE.test(player) ? players.find((p) => p.id === player) : null;
  const myRun = me ? runs[me.id] : null;

  /* 迷你排行榜：名次、姓名、分數、當前題號、連擊 */
  const board = players.map((p) => ({
    name: p.name,
    score: p.score || 0,
    curQ: Math.min(runs[p.id].idx, game.count),
    done: runs[p.id].phase === "done",
    streak: runs[p.id].streak,
    isMe: !!(me && p.id === me.id)
  })).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  /* 我跑完成（或場次已結束）→ finished：即時 standings＋逐題回顧 */
  if (myRun && (myRun.phase === "done" || gameEnded)) {
    const standings = players.map((p) => ({ name: p.name, score: p.score || 0, isMe: !!(me && p.id === me.id) }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const review = [];
    for (let i = 0; i < game.count; i++) {
      const qq = (game.questions || [])[i];
      if (!qq) continue;
      review.push({
        q: qq.q,
        options: qq.options,
        correct: qq.c,
        picks: players.map((p) => {
          const a = allAnswers.find((x) => x.player_id === p.id && x.q_index === i);
          return { name: p.name, option: a ? a.option : null, correct: a ? !!a.correct : false, points: a ? a.points || 0 : 0, isMe: !!(me && p.id === me.id) };
        })
      });
    }
    const myScore = me ? (me.score || 0) : 0;
    const top = standings[0] ? standings[0].score : 0;
    const higher = standings.filter((s) => s.score > myScore).length;
    const tiedTop = standings.filter((s) => s.score === top).length;
    json(res, 200, {
      status: "finished", now: nowIso, total: game.count, gameEnded,
      me: me ? { name: me.name, score: myScore, streak: myRun.streak } : null,
      standings,
      result: !me ? null : (higher > 0 ? "lose" : tiedTop > 1 ? "tie" : "win"),
      review
    });
    return;
  }

  /* 結果停留（作答或逾時）→ feedback：單人式即時回饋＋正解 */
  if (myRun && myRun.phase === "feedback") {
    const q = (game.questions || [])[myRun.idx];
    json(res, 200, {
      status: "feedback", now: nowIso, total: game.count, index: myRun.idx, spq: game.time_limit,
      q: q ? q.q : "",
      options: q ? q.options : [],
      correct: q ? q.c : null,
      timeout: !!myRun.timeout,
      feedbackEndsAt: new Date(myRun.resolvedAt + FEEDBACK_MS).toISOString(),
      next: nextPreview(game, myRun.idx + 1, myRun.resolvedAt + FEEDBACK_MS),
      me: {
        option: myRun.lastRow ? myRun.lastRow.option : null,
        correct: myRun.lastRow ? !!myRun.lastRow.correct : false,
        points: myRun.lastRow ? myRun.lastRow.points || 0 : 0,
        score: me.score || 0,
        streak: myRun.streak
      },
      board
    });
    return;
  }

  /* 作答中 → question：我的當前題與誠實時間窗（絕不洩漏正解） */
  const qi = myRun ? myRun.idx : 0;
  const q = (game.questions || [])[qi];
  if (!q) {
    json(res, 200, { status: "finished", now: nowIso, total: game.count, gameEnded, me: me ? { name: me.name, score: me.score || 0, streak: myRun ? myRun.streak : 0 } : null, standings: board.map((b) => ({ name: b.name, score: b.score, isMe: b.isMe })), result: null, review: [] });
    return;
  }
  const startMs = myRun ? myRun.windowStart : Date.parse(game.q_started_at) + FIRST_SETTLE_MS;
  json(res, 200, {
    status: "question", now: nowIso, total: game.count, index: qi, spq: game.time_limit,
    q: q.q,
    options: q.options,
    startedAt: new Date(startMs).toISOString(),
    endsAt: new Date(startMs + game.time_limit * 1000).toISOString(),
    acceptsUntil: new Date(startMs + game.time_limit * 1000 + graceMs(game)).toISOString(),
    me: me ? { score: me.score || 0, streak: myRun ? myRun.streak : 0 } : null,
    board
  });
}

/* ---------- op=answer ---------- */
async function handleAnswer(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 1000, 60000, "duel:answer")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const pin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
  const playerId = String(body.player || "");
  const index = Number(body.index);
  const option = Number(body.option);
  if (!UUID_RE.test(playerId)) { json(res, 400, { error: "無效的玩家。" }); return; }

  const game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰。" }); return; }
  if (game.status !== "question") { json(res, 400, { error: "現在不是作答時間。" }); return; }

  const players = await getPlayers(game.id);
  const me = players.find((p) => p.id === playerId);
  if (!me) { json(res, 400, { error: "玩家不存在，請重新加入。" }); return; }

  const myAnswers = (await getAllAnswers(game.id))
    .filter((a) => a.player_id === playerId)
    .sort((a, b) => a.q_index - b.q_index);
  const run = deriveRun(game, myAnswers, Date.now());
  const idx = run.idx;
  if (run.phase === "done") { json(res, 400, { error: "你已完成全部題目。" }); return; }
  /* 遲到接受：若 POST 與伺服器的自動逾時結算賽跑（≤800ms 內抵達），仍接受此答案——
     計分以「按下瞬間」為準（時間窗已過 → 答對 400×倍率下限）；
     跑道已按逾時鏈式前進，deriveRun 會把遲來的 row 鈐在 acceptEnd 上，不受影響。 */
  let lateAccept = false;
  if (index === idx && run.phase === "feedback") {
    if (!(run.timeout && Date.now() - run.resolvedAt <= LATE_ACCEPT_MS)) {
      json(res, 200, { ok: true, already: true });
      return;
    }
    lateAccept = true;
  }
  if (index < idx) {
    const had = myAnswers.some((a) => a.q_index === index);
    if (had) { json(res, 200, { ok: true, already: true }); return; }
    json(res, 400, { error: "時間已到。" }); // 逾時已自動跳題
    return;
  }
  if (index !== idx) { json(res, 400, { error: "題目已切換。" }); return; }

  const q = (game.questions || [])[idx];
  if (!q || !Number.isInteger(option) || option < 0 || option >= q.options.length) {
    json(res, 400, { error: "無效的選項。" });
    return;
  }

  // 計分：base = 400 + 600 × 剩餘比例（即答 1000、最後一刻 400；窗開前 clamp 1）；
  //       grace 內 clamp 0 → 400 下限；連擊倍率乘於 base。接受窗內的答對必有分。
  const windowMs = game.time_limit * 1000;
  /* 計分以「按下瞬間」的剩餘時間為準：客戶端送出 remainingMs（按下時的剩餘 ms），
     伺服器核對正解、並把聲稱值夾在 [0, 時間窗]；缺值時退回伺服器時鐘（遲到接受 → 0）。 */
  const claimed = Number(body.remainingMs);
  const remaining = Number.isFinite(claimed)
    ? Math.max(0, Math.min(claimed, windowMs))
    : Math.max(0, lateAccept ? 0 : run.windowEnd - Date.now());
  const correct = option === q.c;
  const streak = run.streak; // 本題前已連對數（逾時已在行走中重設）
  let points = 0;
  let finalScore = Number(me.score) || 0;
  if (correct) {
    const ratio = Math.max(0, Math.min(1, remaining / windowMs));
    points = Math.round((400 + 600 * ratio) * streakMultiplier(streak));
  }

  const ins = await sb("/rest/v1/answers", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({ game_id: game.id, player_id: playerId, q_index: idx, option, correct, points })
  });
  if (!ins.ok) {
    const t = await ins.text();
    if (ins.status === 409 || /duplicate|conflict/i.test(t)) { json(res, 200, { ok: true, already: true }); return; }
    json(res, 502, { error: "提交失敗：" + t.slice(0, 150) });
    return;
  }
  let insRow = null;
  try { insRow = JSON.parse(await ins.text())[0] || null; } catch (e) {}

  if (points > 0) {
    // 分數累加：PATCH 失敗重試一次；仍失敗则以 answers 帳本總和為準再試（避免計分永久分歧）
    let target = (Number(me.score) || 0) + points;
    const patchScore = (v) => sb("/rest/v1/players?id=eq." + playerId, {
      method: "PATCH",
      headers: serviceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ score: v })
    });
    let pr = await patchScore(target);
    if (!pr.ok) pr = await patchScore(target);
    if (!pr.ok) {
      const rows = (await getAllAnswers(game.id)).filter((a) => a.player_id === playerId);
      target = rows.reduce((s, a) => s + (a.points || 0), 0);
      await patchScore(target);
    }
    finalScore = target;
  }

  json(res, 200, {
    ok: true,
    correct,
    points,
    answer: q.c,
    streak: correct ? streak + 1 : 0,
    score: finalScore,
    done: idx + 1 >= game.count,
    next: nextPreview(game, idx + 1, (lateAccept ? run.resolvedAt : answerMs(insRow, Date.now())) + FEEDBACK_MS)
  });
}

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const op = url.searchParams.get("op") || "";

    if (req.method === "GET" && op === "state") { await handleState(req, res, url); return; }

    if (req.method !== "POST") { json(res, 405, { error: "Method not allowed" }); return; }
    const body = await readBody(req);

    if (op === "create") { await handleCreate(req, res, body); return; }
    if (op === "join") { await handleJoin(req, res, body); return; }
    if (op === "ready") { await handleReady(req, res, body); return; }
    if (op === "answer") { await handleAnswer(req, res, body); return; }

    json(res, 400, { error: "未知的操作。" });
  } catch (err) {
    json(res, 500, { error: "伺服器錯誤：" + String(err && err.message || err) });
  }
};
