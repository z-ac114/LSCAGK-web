// /api/duel — 1v1 對戰（無主持台；單一函數，依 op 分派）
//   POST ?op=create  {seed, name, count, spq, questions[]} — 以 seed 建立對戰房（建立者即 P1）
//   POST ?op=join    {seed, name}                — 以同一 seed 加入（最多 2 人）
//   POST ?op=start   {pin, player}               — 2 人到齊後任一人開始
//   GET  ?op=state&pin=&player=                  — 輪詢；伺服器權威推進階段（逾時／雙方已答／揭示結束）
//   POST ?op=answer  {pin, player, index, option}
//
// 計分：答對 = 100 × (剩餘時間 ÷ 時間窗) × 連擊倍率（每連續答對 +0.1，上限 ×2）；答錯 0 分。
// 題組由建立者客戶端以 seed 自題庫（含雲端覆寫層）決定，兩人所見完全一致。
//
// 階段：lobby → question →（逾時或雙方已答）→ reveal（REVEAL_MS）→ question … → ended
// 安全：question 階段絕不回傳正確答案；全部速率限制；seed 只在伺服器雜湊成對戰碼。
"use strict";
const { readBody, json, serviceHeaders, sb, UUID_RE } = require("../lib/admin-util");
const { fetchGame, rateLimit, sanitizeQuestion } = require("../lib/game-util");

const REVEAL_MS = 2600;          // 揭示停留時間
const MAX_PLAYERS_DUEL = 4;
const MIN_PLAYERS_START = 2;
const MIN_COUNT = 1, MAX_COUNT = 50;
const MIN_SPQ = 3, MAX_SPQ = 30; // 秒／題

/* ---------- seed → 6 位對戰碼（決定性；同一 seed 必得同一碼） ---------- */
function seedPin(seed) {
  const s = String(seed).trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return String(100000 + (h % 900000));
}

function validSeed(seed) {
  const s = String(seed || "").trim();
  return s.length >= 3 && s.length <= 16 ? s : null;
}

/* ---------- 共用 ---------- */
async function getPlayers(gameId) {
  const r = await sb("/rest/v1/players?select=id,name,score&game_id=eq." + gameId + "&order=id.asc&limit=8", { headers: serviceHeaders() });
  return r.ok ? JSON.parse(await r.text()) : [];
}

async function getAllAnswers(gameId) {
  const r = await sb("/rest/v1/answers?select=player_id,q_index,option,correct,points&game_id=eq." + gameId + "&order=q_index.asc&limit=400", { headers: serviceHeaders() });
  return r.ok ? JSON.parse(await r.text()) : [];
}

/* 依全部作答紀錄，導出每位玩家：已完成題數、現時連擊、本題已答 */
function derivePlayerStats(players, allAnswers, currentQIndex) {
  const byPlayer = {};
  players.forEach((p) => { byPlayer[p.id] = { answeredCount: 0, streak: 0, answeredCurrent: false, lastByQ: {} }; });
  allAnswers.forEach((a) => {
    const st = byPlayer[a.player_id];
    if (!st) return;
    if (a.q_index === currentQIndex) st.answeredCurrent = true;
    st.lastByQ[a.q_index] = a;
  });
  players.forEach((p) => {
    const st = byPlayer[p.id];
    st.answeredCount = Object.keys(st.lastByQ).length;
  });
  // 連擊：由最已答題往回數連續答對
  players.forEach((p) => {
    const st = byPlayer[p.id];
    let streak = 0;
    const idxs = Object.keys(st.lastByQ).map(Number).sort((a, b) => b - a);
    for (const i of idxs) {
      if (st.lastByQ[i].correct) streak++;
      else break;
    }
    st.streak = streak;
    delete st.lastByQ;
  });
  return byPlayer;
}

/* 連擊倍率：本題之前已連對 n 題 → 倍率 min(1 + 0.1n, 2) */
function streakMultiplier(streakBefore) {
  return Math.min(1 + 0.1 * Math.max(0, streakBefore), 2);
}

/* 條件式推進：只在遊戲仍處於預期 (status, q_index) 時套用，避免雙方輪詢同時推進 */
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

/* 伺服器權威推進：逾時→揭示；揭示結束→下一題或結束。回傳（可能已推進的）最新 game 列 */
async function settlePhase(game) {
  const now = Date.now();
  if (game.status === "question") {
    const ends = Date.parse(game.q_ends_at);
    if (ends && now >= ends) {
      const updated = await guardedAdvance(game.pin, "question", game.q_index || 0, { status: "reveal" });
      if (updated) return updated;
      game.status = "reveal";
    }
  } else if (game.status === "reveal") {
    const revealEnd = Date.parse(game.q_ends_at) + REVEAL_MS;
    if (now >= revealEnd) {
      const qi = game.q_index || 0;
      const next = qi + 1;
      const patch = next >= game.count
        ? { status: "ended" }
        : { status: "question", q_index: next, q_started_at: new Date(now).toISOString(), q_ends_at: new Date(now + (game.time_limit * 1000)).toISOString() };
      const updated = await guardedAdvance(game.pin, "reveal", qi, patch);
      if (updated) return updated;
      game.status = patch.status;
      if (patch.q_index != null) game.q_index = next;
    }
  }
  return game;
}

/* ---------- op=create ---------- */
async function handleCreate(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 10, 60000, "duel:create")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const seed = validSeed(body.seed);
  const name = String(body.name || "").trim().slice(0, 16);
  const count = Math.max(MIN_COUNT, Math.min(MAX_COUNT, Number(body.count) || 10));
  const spq = Math.max(MIN_SPQ, Math.min(MAX_SPQ, Number(body.spq) || 5));
  if (!seed) { json(res, 400, { error: "請輸入 3–16 字元的對戰碼。" }); return; }
  if (!name) { json(res, 400, { error: "請輸入名字。" }); return; }
  const qs = (Array.isArray(body.questions) ? body.questions.map(sanitizeQuestion) : []);
  if (qs.length !== count || qs.some((q) => !q)) {
    json(res, 400, { error: "題目資料無效，請重新建立。" });
    return;
  }

  const pin = seedPin(seed);
  const existing = await fetchGame(pin);
  if (existing) { json(res, 409, { error: "此對戰碼已有對戰（進行中或已結束），請換一個 seed。" }); return; }

  const ins = await sb("/rest/v1/games", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({
      pin, bank: "duel", count, time_limit: spq,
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
    body: JSON.stringify({ game_id: game.id, pin, name })
  });
  const pt = await pr.text();
  if (!pr.ok) { json(res, 502, { error: "加入失敗：" + pt.slice(0, 150) }); return; }
  let prow = [];
  try { prow = JSON.parse(pt); } catch (e) {}
  json(res, 200, { pin, playerId: prow[0] && prow[0].id });
}

/* ---------- op=join ---------- */
async function handleJoin(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 30, 60000, "duel:join")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const seed = validSeed(body.seed);
  const name = String(body.name || "").trim().slice(0, 16);
  if (!seed) { json(res, 400, { error: "請輸入 3–16 字元的對戰碼。" }); return; }
  if (!name) { json(res, 400, { error: "請輸入名字。" }); return; }

  const pin = seedPin(seed);
  const game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰碼，請向對方確認。" }); return; }
  if (game.status !== "lobby") { json(res, 400, { error: "對戰已開始或已結束，未能加入。" }); return; }

  const players = await getPlayers(game.id);
  if (players.length >= MAX_PLAYERS_DUEL) { json(res, 400, { error: "對戰已滿（2 人）。" }); return; }
  if (players.some((p) => String(p.name).toLowerCase() === name.toLowerCase())) {
    json(res, 400, { error: "此名字已被對方使用，請換一個。" });
    return;
  }

  const ins = await sb("/rest/v1/players", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({ game_id: game.id, pin, name })
  });
  const t = await ins.text();
  if (!ins.ok) { json(res, 502, { error: "加入失敗：" + t.slice(0, 150) }); return; }
  let prow = [];
  try { prow = JSON.parse(t); } catch (e) {}
  json(res, 200, { pin, playerId: prow[0] && prow[0].id });
}

/* ---------- op=start ---------- */
async function handleStart(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 30, 60000, "duel:start")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const pin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
  const playerId = String(body.player || "");
  if (!UUID_RE.test(playerId)) { json(res, 400, { error: "無效的玩家。" }); return; }
  const game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰。" }); return; }
  if (game.status !== "lobby") { json(res, 200, { ok: true, already: true }); return; }

  const players = await getPlayers(game.id);
  if (players.length < MIN_PLAYERS_START) { json(res, 400, { error: "等待對手加入（至少 2 人才可開始）。" }); return; }
  if (!players.some((p) => p.id === playerId)) { json(res, 400, { error: "你不是此對戰的玩家。" }); return; }

  const now = Date.now();
  const updated = await guardedAdvance(pin, "lobby", 0, {
    status: "question", q_index: 0,
    q_started_at: new Date(now).toISOString(),
    q_ends_at: new Date(now + game.time_limit * 1000).toISOString()
  });
  if (!updated) { json(res, 200, { ok: true, already: true }); return; }
  json(res, 200, { ok: true });
}

/* ---------- op=state ---------- */
async function handleState(req, res, url) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 600, 60000, "duel:state")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const pin = String(url.searchParams.get("pin") || "").replace(/\D/g, "").slice(0, 6);
  const player = String(url.searchParams.get("player") || "");
  let game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰碼。" }); return; }
  game = await settlePhase(game);

  const nowIso = new Date().toISOString();
  const base = { status: game.status, now: nowIso, total: game.count, index: game.q_index || 0, spq: game.time_limit };
  const players = await getPlayers(game.id);
  const me = player && UUID_RE.test(player) ? players.find((p) => p.id === player) : null;
  const opp = me ? players.find((p) => p.id !== me.id) || null : null;

  if (game.status === "lobby") {
    json(res, 200, Object.assign(base, {
      players: players.map((p) => p.name),
      maxPlayers: MAX_PLAYERS_DUEL,
      canStart: players.length >= MIN_PLAYERS_START
    }));
    return;
  }

  const qi = game.q_index || 0;
  const q = (game.questions || [])[qi];
  const allAnswers = await getAllAnswers(game.id);
  const stats = derivePlayerStats(players, allAnswers, qi);

  /* 迷你排行榜：名次、姓名、分數、已完成題數、連擊 */
  const board = players.map((p) => ({
    name: p.name,
    score: p.score || 0,
    answeredCount: stats[p.id] ? stats[p.id].answeredCount : 0,
    streak: stats[p.id] ? stats[p.id].streak : 0,
    answeredCurrent: stats[p.id] ? stats[p.id].answeredCurrent : false,
    isMe: !!(me && p.id === me.id)
  })).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  if (game.status === "question") {
    if (!q || qi >= game.count) {
      json(res, 200, Object.assign(base, { status: "ended" }));
      return;
    }
    const mine = me ? allAnswers.find((a) => a.player_id === me.id && a.q_index === qi) : null;
    json(res, 200, Object.assign(base, {
      q: q.q,
      options: q.options,
      endsAt: game.q_ends_at,
      startedAt: game.q_started_at,
      me: me ? {
        score: me.score || 0,
        streak: stats[me.id] ? stats[me.id].streak : 0,
        answered: !!mine
      } : null,
      board
    }));
    return;
  }

  if (game.status === "reveal") {
    const mine = me ? allAnswers.find((a) => a.player_id === me.id && a.q_index === qi) : null;
    json(res, 200, Object.assign(base, {
      q: q ? q.q : "",
      options: q ? q.options : [],
      correct: q ? q.c : null,
      endsAt: game.q_ends_at,
      me: me ? {
        option: mine ? mine.option : null,
        correct: mine ? !!mine.correct : false,
        points: mine ? mine.points || 0 : 0,
        score: me.score || 0,
        streak: stats[me.id] ? stats[me.id].streak : 0
      } : null,
      picks: players.map((p) => {
        const a = allAnswers.find((x) => x.player_id === p.id && x.q_index === qi);
        return {
          name: p.name, score: p.score || 0,
          option: a ? a.option : null,
          correct: a ? !!a.correct : false,
          points: a ? a.points || 0 : 0,
          isMe: !!(me && p.id === me.id)
        };
      }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)),
      board
    }));
    return;
  }

  /* ended：總分榜 + 逐題回顧（所有人） */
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
  json(res, 200, Object.assign(base, {
    me: me ? { name: me.name, score: myScore } : null,
    standings,
    result: !me ? null : (higher > 0 ? "lose" : tiedTop > 1 ? "tie" : "win"),
    review
  }));
}

/* ---------- op=answer ---------- */
async function handleAnswer(req, res, body) {
  if (!process.env.SUPABASE_SERVICE_KEY) { json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY。" }); return; }
  if (!rateLimit(req, 600, 60000, "duel:answer")) { json(res, 429, { error: "請稍後再試。" }); return; }

  const pin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
  const playerId = String(body.player || "");
  const index = Number(body.index);
  const option = Number(body.option);
  if (!UUID_RE.test(playerId)) { json(res, 400, { error: "無效的玩家。" }); return; }

  let game = await fetchGame(pin);
  if (!game) { json(res, 404, { error: "找不到此對戰。" }); return; }

  // 寬限期：逾時後 20% 時間窗（最多 2 秒）內仍接受，補償網絡與冷啟動延遲
  const GRACE_MS = Math.min(2000, game.time_limit * 200);
  const endsMs = Date.parse(game.q_ends_at) || 0;
  const withinGrace = Date.now() <= endsMs + GRACE_MS;
  if (game.status !== "question") { json(res, 400, { error: "現在不是作答時間。" }); return; }
  if (!withinGrace) { json(res, 400, { error: "時間已到。" }); return; }
  if (index !== game.q_index) { json(res, 400, { error: "題目已切換。" }); return; }

  const players = await getPlayers(game.id);
  const me = players.find((p) => p.id === playerId);
  if (!me) { json(res, 400, { error: "玩家不存在，請重新加入。" }); return; }

  const q = (game.questions || [])[game.q_index || 0];
  if (!q || !Number.isInteger(option) || option < 0 || option >= q.options.length) {
    json(res, 400, { error: "無效的選項。" });
    return;
  }

  // 計分：100 × 剩餘時間比例 × 連擊倍率
  const myAnswers = (await getAllAnswers(game.id)).filter((a) => a.player_id === playerId);
  if (myAnswers.some((a) => a.q_index === game.q_index)) { json(res, 200, { ok: true, already: true }); return; }
  // 由後往前數連續答對（只計本題之前的題目）
  let streak = 0;
  for (let i = myAnswers.length - 1; i >= 0; i--) {
    const a = myAnswers[i];
    if (a.q_index >= game.q_index) continue;
    if (a.correct) streak++; else break;
  }
  const correct = option === q.c;
  const remaining = Math.max(0, endsMs - Date.now());
  const multiplier = correct ? streakMultiplier(streak) : 1;
  const points = correct ? Math.round(100 * remaining / (game.time_limit * 1000) * multiplier) : 0;

  const ins = await sb("/rest/v1/answers", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify({ game_id: game.id, player_id: playerId, q_index: game.q_index, option, correct, points })
  });
  if (!ins.ok) {
    const t = await ins.text();
    if (ins.status === 409 || /duplicate|conflict/i.test(t)) { json(res, 200, { ok: true, already: true }); return; }
    json(res, 502, { error: "提交失敗：" + t.slice(0, 150) });
    return;
  }

  if (points > 0) {
    await sb("/rest/v1/players?id=eq." + playerId, {
      method: "PATCH",
      headers: serviceHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ score: (Number(me.score) || 0) + points })
    });
  }

  // 所有已加入玩家都已作答 → 立即進入揭示（條件式，避免與逾時推進競爭）
  const playersNow = await getPlayers(game.id);
  const answersNow = await getAllAnswers(game.id);
  const answeredCurrent = answersNow.filter((a) => a.q_index === (game.q_index || 0)).length;
  if (playersNow.length > 0 && answeredCurrent >= playersNow.length) {
    await guardedAdvance(pin, "question", game.q_index || 0, { status: "reveal", q_ends_at: new Date().toISOString() });
  }

  json(res, 200, { ok: true, correct, points, streak: correct ? streak + 1 : 0 });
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
    if (op === "start") { await handleStart(req, res, body); return; }
    if (op === "answer") { await handleAnswer(req, res, body); return; }

    json(res, 400, { error: "未知的操作。" });
  } catch (err) {
    json(res, 500, { error: "伺服器錯誤：" + String(err && err.message || err) });
  }
};
