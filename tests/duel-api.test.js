// duel-api.test.js — /api/duel 全流程測試（in-memory fake sb()，無需 Supabase）
// 執行：node tests/duel-api.test.js
// 修訂 4：就緒制（op=ready，全員就緒自動開跑；q_index=-1 標記列）、
//         節奏 5s 作答＋2s 對/錯顯示（FEEDBACK_MS 2000）、小寬限（≤600ms）。
"use strict";

process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "test-pass";
process.env.SUPABASE_SERVICE_KEY = "test-key";

/* ---------- 時鐘控制 ---------- */
let NOW = 1730000000000;
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(NOW);
    else super(...args);
  }
  static now() { return NOW; }
};

/* ---------- in-memory Supabase fake ---------- */
const db = { games: [], players: [], answers: [], question_overrides: [] };
let uuidSeq = 0;
function uuid() {
  uuidSeq++;
  const h = uuidSeq.toString(16).padStart(12, "0");
  return `aaaaaaaa-bbbb-cccc-dddd-${h}`;
}

function parseFilters(search) {
  const out = [];
  search.split("&").forEach((kv) => {
    const eq = kv.indexOf("=");
    if (eq === -1) return;
    const k = decodeURIComponent(kv.slice(0, eq));
    const v = decodeURIComponent(kv.slice(eq + 1));
    if (v.startsWith("eq.")) out.push([k, "eq", v.slice(3)]);
    else if (v.startsWith("gte.")) out.push([k, "gte", v.slice(4)]);
  });
  return out;
}

function matchRow(row, filters) {
  return filters.every(([k, op, v]) => {
    if (op === "gte") return Number(row[k]) >= Number(v);
    return String(row[k]) === String(v);
  });
}

async function fakeSb(path, options) {
  options = options || {};
  const qIdx = path.indexOf("?");
  const table = path.slice("/rest/v1/".length, qIdx === -1 ? undefined : qIdx);
  const filters = qIdx === -1 ? [] : parseFilters(path.slice(qIdx + 1));
  const body = options.body ? JSON.parse(options.body) : null;
  const representation = /return=representation/.test(String((options.headers || {}).Prefer || ""));

  const respond = (status, rows) => ({ ok: status < 400, status, text: async () => JSON.stringify(rows) });

  await Promise.resolve(); // 模擬非同步交錯

  if (options.method === "POST") {
    const bodies = Array.isArray(body) ? body : [body];
    const rows = bodies.map((b) => Object.assign({ id: uuid(), created_at: new Date().toISOString() }, b));
    rows.forEach((r) => db[table].push(r));
    return respond(201, representation ? rows : []);
  }
  if (options.method === "PATCH") {
    const matched = db[table].filter((r) => matchRow(r, filters));
    matched.forEach((r) => Object.assign(r, body));
    return respond(200, representation ? matched : []);
  }
  if (options.method === "DELETE") {
    const matched = db[table].filter((r) => matchRow(r, filters));
    db[table] = db[table].filter((r) => !matchRow(r, filters));
    return respond(200, representation ? matched : []);
  }
  return respond(200, db[table].filter((r) => matchRow(r, filters)));
}

const adminUtil = require("../lib/admin-util");
adminUtil.sb = fakeSb;
const duel = require("../api/duel.js");
const adminApi = require("../api/admin.js");

/* ---------- HTTP fakes ---------- */
function req(method, url, body) {
  return { method, url, headers: { "x-forwarded-for": "10.0.0.1" }, body: body || undefined };
}
function res() {
  return {
    statusCode: 0, out: null,
    setHeader() {}, end(t) { this.out = JSON.parse(t); }
  };
}
async function call(method, url, body) {
  const r = res();
  await duel(req(method, url, body), r);
  return r;
}
const post = (op, body) => call("POST", "/api/duel?op=" + op, body);
const state = (pin, player) => call("GET", "/api/duel?op=state&pin=" + pin + "&player=" + (player || ""));

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ FAIL: " + label); }
}
function eq(a, b, label) {
  const good = JSON.stringify(a) === JSON.stringify(b);
  ok(good, label + (good ? "" : ` — got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`));
}

/* ---------- 資料 ---------- */
const QUESTIONS = [
  { q: "1+1=?", options: ["1", "2", "3", "4"], c: 1 },
  { q: "2+2=?", options: ["3", "4", "5", "6"], c: 1 },
  { q: "3+3=?", options: ["5", "6", "7", "8"], c: 1 }
];
const CODE = "246810";
/* spq = 5s：窗 5000、grace 500、FEEDBACK 2000（5s 作答＋2s 對/錯）、首題 FIRST_SETTLE 1000
   首題窗 = 開跑 +1000 起；答題/逾時後下一題窗 = 解算點 + 2000 起 */

(async () => {
  console.log("— create / join —");
  let r = await post("create", { code: "12ab34", name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 400, "非 6 位數字對戰碼 → 400");

  r = await post("create", { code: CODE, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 200, "create 200");
  const P1 = r.out.playerId;
  eq(r.out.pin, CODE, "pin = 對戰碼本身");

  r = await post("create", { code: CODE, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 409, "同對戰碼重建 → 409");

  r = await post("join", { code: "999999", name: "小美" });
  eq(r.statusCode, 404, "未知對戰碼加入 → 404");

  r = await post("join", { code: CODE, name: "小美" });
  eq(r.statusCode, 200, "join 200");
  const P2 = r.out.playerId;
  r = await post("join", { code: CODE, name: "小華" });
  const P3 = r.out.playerId;

  console.log("— 就緒制：全員就緒才開跑 —");
  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 1 });
  eq(r.statusCode, 400, "開跑前作答 → 400");

  r = await post("ready", { pin: CODE, player: P1 });
  eq(r.statusCode, 200, "P1 ready 200");
  eq(r.out.started, false, "僅一人就緒 → 不開跑");

  r = await state(CODE, P1);
  eq(r.out.status, "lobby", "仍在 lobby");
  eq(r.out.meReady, true, "meReady true");
  eq(r.out.allReady, false, "allReady false");
  eq(r.out.players.find((p) => p.isMe).ready, true, "玩家列含就緒旗標");

  const T0 = NOW;
  r = await post("ready", { pin: CODE, player: P2 });
  eq(r.out.started, false, "P3 未就緒 → 仍不開跑");

  r = await post("ready", { pin: CODE, player: P3 });
  eq(r.out.started, true, "全員就緒 → 自動開跑");
  eq(db.games[0].status, "question", "games.status → question");

  r = await post("ready", { pin: CODE, player: P1 });
  eq(r.out.already, true, "開跑後 ready → already");

  console.log("— 即答 = 1000；回應附 prefetch next —");
  NOW = T0 + 1000; // 首題窗 T0+1000 起
  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 1 });
  eq(r.out.correct, true, "P1 q0 答對");
  eq(r.out.points, 1000, "P1 q0 即答 = 1000");
  eq(r.out.done, false, "尚未完成");
  ok(r.out.next && r.out.next.index === 1 && r.out.next.q === "2+2=?", "回應 prefetch 下一題");
  ok(!("correct" in r.out.next), "prefetch 不洩漏正解");
  ok(Date.parse(r.out.next.startedAt) - NOW === 2000, "next.startedAt = 解算點 + FEEDBACK 2000");
  ok(Date.parse(r.out.next.endsAt) - NOW === 7000, "next.endsAt = startedAt + 5000");

  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 2 });
  eq(r.out.already, true, "重複作答 → already");

  console.log("— 窗內中段作答；同題各自計分 —");
  NOW = T0 + 3500; // 剩 2.5s
  r = await post("answer", { pin: CODE, player: P2, index: 0, option: 1 });
  eq(r.out.correct, true, "P2 q0 也答對（獨立計分）");
  eq(r.out.points, 700, "P2 q0 = 700");

  console.log("— feedback 2 秒顯示對/錯 —");
  NOW = T0 + 1100;
  r = await state(CODE, P1);
  eq(r.out.status, "feedback", "作答後進入 feedback");
  eq(r.out.correct, 1, "feedback 提供正解");
  eq(r.out.me.points, 1000, "me 本題得分");
  ok(Date.parse(r.out.feedbackEndsAt) - NOW === 1900, "feedbackEndsAt = 作答 +2000");
  ok(r.out.next && r.out.next.index === 1, "feedback payload 附 prefetch next");

  console.log("— 鏈式時間窗：下一題由解算點 +2000 起 —");
  NOW = T0 + 3100;
  r = await state(CODE, P1);
  eq(r.out.status, "question", "P1 推進到 q1");
  eq(r.out.index, 1, "P1 index 1");
  ok(!("correct" in r.out), "question 階段不洩漏 correct");
  ok(Date.parse(r.out.startedAt) - NOW === -100, "startedAt = 作答點 +2000（T0+3000）");
  ok(Date.parse(r.out.endsAt) - NOW === 4900, "endsAt = startedAt + 5000");
  ok(Date.parse(r.out.acceptsUntil) - NOW === 5400, "acceptsUntil = endsAt + grace 500");
  const bP1 = r.out.board.find((x) => x.isMe), bP2 = r.out.board.find((x) => x.name === "小美");
  eq(bP1.curQ, 1, "board：P1 當前題號 1");
  eq(bP2.curQ, 0, "board：P2 當前題號 0");

  console.log("— 連擊倍率 —");
  NOW = T0 + 4500; // P1 q1 窗 3000..8000 → 剩 3500
  r = await post("answer", { pin: CODE, player: P1, index: 1, option: 1 });
  eq(r.out.points, 902, "P1 q1 = round((400+600×0.7)×1.1) = 902");
  eq(r.out.streak, 2, "P1 streak 2");

  console.log("— 答錯 0 分、streak 歸零 —");
  NOW = T0 + 7000; // P2 q1 窗 = 3500+2000 → 5500..10500
  r = await post("answer", { pin: CODE, player: P2, index: 1, option: 0 });
  eq(r.out.correct, false, "P2 q1 答錯");
  eq(r.out.points, 0, "答錯 0 分");
  eq(r.out.streak, 0, "streak 歸零");

  console.log("— 逾時自動跳題 —");
  NOW = T0 + 6600; // P3 q0 窗 1000..6000，accept till 6500
  r = await state(CODE, P3);
  eq(r.out.status, "feedback", "逾時 → feedback");
  eq(r.out.me.option, null, "未作答 option null");
  eq(r.out.me.points, 0, "逾時 0 分");
  ok(r.out.timeout === true, "標記 timeout");
  ok(Date.parse(r.out.feedbackEndsAt) - NOW === 1900, "beat 至 逾時點 +2000");
  ok(r.out.next && r.out.next.index === 1, "逾時 feedback 亦 prefetch next");

  NOW = T0 + 8600;
  r = await state(CODE, P3);
  eq(r.out.status, "question", "逾時後自動前進到 q1");
  eq(r.out.index, 1, "P3 index 1");
  eq(r.out.me.streak, 0, "逾時中斷連擊");
  ok(Date.parse(r.out.startedAt) - NOW === -100, "新窗起點 = 逾時點 +2000（T0+8500）");

  r = await post("answer", { pin: CODE, player: P3, index: 0, option: 1 });
  eq(r.statusCode, 400, "逾時題作答 → 400 時間已到");

  console.log("— 逾時重設連擊後重新累積 —");
  NOW = T0 + 8700; // P3 q1 窗 8500..13500
  r = await post("answer", { pin: CODE, player: P3, index: 1, option: 1 });
  eq(r.out.points, 976, "P3 q1 = round((400+600×0.96)×1.0) = 976");
  eq(r.out.streak, 1, "P3 streak 重新累積");

  console.log("— grace 內作答 = 400 下限 —");
  NOW = T0 + 16000; // P3 q2 窗 = 8700+2000 → 10700..15700，accept till 16200
  r = await post("answer", { pin: CODE, player: P3, index: 2, option: 1 });
  eq(r.out.correct, true, "P3 q2 答對（grace 內）");
  eq(r.out.points, 440, "grace 內 = 400×1.1 = 440");
  eq(r.out.done, true, "P3 完成");
  ok(r.out.next == null, "最後一題 → next null");

  console.log("— 跑完成／全員完成結算 —");
  NOW = T0 + 7000; // P1 q2 窗 = 4500+2000 → 6500..11500
  r = await post("answer", { pin: CODE, player: P1, index: 2, option: 1 });
  eq(r.out.points, 1128, "P1 q2 = round((400+600×0.9)×1.2) = 1128");
  eq(r.out.done, true, "P1 完成");
  eq(r.out.score, 3030, "P1 總分 1000+902+1128");

  NOW = T0 + 10000; // P2 q2 窗 = 7000+2000 → 9000..14000
  r = await post("answer", { pin: CODE, player: P2, index: 2, option: 1 });
  eq(r.out.points, 880, "P2 q2 = round((400+600×0.8)×1.0) = 880");
  eq(r.out.done, true, "P2 完成");

  r = await state(CODE, P1);
  eq(r.out.status, "finished", "P1 跑完成 → finished");
  eq(r.out.gameEnded, false, "P3 未完成 → gameEnded false");
  eq(db.games[0].status, "question", "場次仍在進行");

  NOW = T0 + 18001; // P3 beat 亦結束（16000+2000）
  r = await state(CODE, P1);
  eq(r.out.gameEnded, true, "全員完成 → gameEnded true");
  eq(r.out.result, "win", "P1 勝");
  eq(r.out.standings[0].score, 3030, "榜首 3030");
  eq(db.games[0].status, "ended", "games.status → ended");

  console.log("— 邊界 —");
  r = await post("answer", { pin: CODE, player: P1, index: 2, option: 1 });
  eq(r.statusCode, 400, "完成後作答 → 400");
  r = await state(CODE, "");
  eq(r.statusCode, 200, "空 player state → 200");
  eq(r.out.me, null, "空 player → me null");
  r = await post("join", { code: CODE, name: "小新" });
  eq(r.statusCode, 400, "ended 後加入 → 400");

  console.log("— 全域期限 —");
  const CODE2 = "135799";
  r = await post("create", { code: CODE2, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  const Q1P1 = r.out.playerId;
  const Q1P2 = (await post("join", { code: CODE2, name: "小美" })).out.playerId;
  await post("ready", { pin: CODE2, player: Q1P1 });
  await post("ready", { pin: CODE2, player: Q1P2 });
  // 期限 = start + 1000 + 3×(5000+500+2000) + 15000 = +39000（start 於 ready 完成時）
  NOW += 38501;
  r = await state(CODE2, Q1P2);
  eq(r.out.status, "finished", "逾全域期限 → finished");
  eq(r.out.gameEnded, true, "gameEnded true");
  eq(db.games[1].status, "ended", "期限觸發 status ended");

  console.log("— admin：對戰記錄（就緒標記列不入选）—");
  let ar = await adminCall("GET", "/api/admin?op=duel-games");
  const row = (ar.out.rows || []).find((x) => String(x.pin) === CODE);
  ok(!!row, "對戰出現在記錄列表");
  eq(row.status, "ended", "記錄狀態 ended");
  eq(row.players[0].score, 3030, "榜首分數");

  ar = await adminCall("GET", "/api/admin?op=duel-report&pin=" + CODE);
  eq(ar.out.review.length, 3, "report 逐題回顧 3 題");
  eq(ar.out.review[0].picks.length, 3, "report 含所有玩家 pick");

  console.log("— admin：刪除對戰記錄 —");
  ar = await adminCall("GET", "/api/admin?op=duel-games");
  eq((ar.out.rows || []).length, 2, "刪除前兩場記錄");
  const code2GameId = db.games.find((g) => String(g.pin) === CODE2).id;
  ar = await adminCall("POST", "/api/admin?op=duel-delete", { pin: "999999" });
  eq(ar.statusCode, 404, "刪除未知對戰 → 404");
  ar = await adminCall("POST", "/api/admin?op=duel-delete", { pin: CODE2 });
  eq(ar.out.deleted, 1, "刪除 CODE2 → deleted 1");
  eq(db.answers.filter((a) => a.game_id === code2GameId).length, 0, "answers 已一併刪除");
  eq(db.players.filter((p) => p.game_id === code2GameId).length, 0, "players 已一併刪除");
  r = await state(CODE2, "");
  eq(r.statusCode, 404, "刪除後 state → 404");
  ar = await adminCall("GET", "/api/admin?op=duel-games");
  eq((ar.out.rows || []).length, 1, "刪除後僅剩一場");

  console.log("— 8 人對戰上限（第 9 人拒絕）—");
  const CODE8 = "888888";
  r = await post("create", { code: CODE8, name: "玩家1", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 200, "8人房建立 200");
  const pIds = [r.out.playerId];
  for (let i = 2; i <= 8; i++) {
    r = await post("join", { code: CODE8, name: "玩家" + i });
    eq(r.statusCode, 200, `玩家${i} 加入 200`);
    pIds.push(r.out.playerId);
  }
  r = await post("join", { code: CODE8, name: "玩家9" });
  eq(r.statusCode, 400, "第 9 人加入 → 400 已滿");
  r = await state(CODE8, pIds[0]);
  eq(r.out.maxPlayers, 8, "maxPlayers = 8");
  eq(r.out.players.length, 8, "共 8 名玩家");
  for (let i = 0; i < 7; i++) {
    r = await post("ready", { pin: CODE8, player: pIds[i] });
    eq(r.out.started, false, `第 ${i + 1} 人就緒 → 仍等其餘`);
  }
  r = await post("ready", { pin: CODE8, player: pIds[7] });
  eq(r.out.started, true, "8 人全員就緒 → 自動開跑");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("測試異常：", e); process.exit(1); });

async function adminCall(method, url, body) {
  const r = res();
  const fakeReq = req(method || "GET", url, body);
  fakeReq.headers["x-admin-user"] = "admin";
  fakeReq.headers["x-admin-pass"] = "test-pass";
  await adminApi(fakeReq, r);
  return r;
}
