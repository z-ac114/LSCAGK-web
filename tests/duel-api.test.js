// duel-api.test.js — /api/duel 全流程測試（in-memory fake sb()，無需 Supabase）
// 執行：node tests/duel-api.test.js
// 修訂 3：單人模式機制——逾時自動跳題、鏈式時間窗、grace 內 400 下限、6 位數對戰碼。
// 修訂 3b：節奏加快——FEEDBACK_MS 600 + SETTLE_MS 300（題間冷卻 0.9s）。
"use strict";

process.env.SUPABASE_SERVICE_KEY = "test-key";
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "test-pass";

/* ---------- 時鐘控制（duel.js 用 Date.now() 與 new Date()） ---------- */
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
const db = { games: [], players: [], answers: [] };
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
    if (v.startsWith("eq.")) out.push([k, v.slice(3)]);
  });
  return out;
}

function matchRow(row, filters) {
  return filters.every(([k, v]) => String(row[k]) === String(v));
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
    // created_at 由資料庫 default now() 蓋章（獨立跑道靠它鏈式推進）
    const row = Object.assign({ id: uuid(), created_at: new Date().toISOString() }, body);
    db[table].push(row);
    return respond(201, representation ? [row] : []);
  }
  if (options.method === "PATCH") {
    const matched = db[table].filter((r) => matchRow(r, filters));
    matched.forEach((r) => Object.assign(r, body));
    return respond(200, representation ? matched : []);
  }
  // GET
  return respond(200, db[table].filter((r) => matchRow(r, filters)));
}

/* 在 require duel.js 前替換 sb（兩模組皆於 require 時解構） */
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

/* ---------- assertions ---------- */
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
const CODE = "246810"; // 6 位數字對戰碼
/* spq = 5s：窗 5000、grace 1000、FEEDBACK 600、SETTLE 300（beat = 900）
   首題窗 = 開跑 +300 起；答題/逾時後下一題窗 = 解算點 + 900 起 */

(async () => {
  console.log("— 6 位數對戰碼：create / join —");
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

  console.log("— start / 首題時間窗（含 SETTLE 緩衝）—");
  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 1 });
  eq(r.statusCode, 400, "開跑前作答 → 400");

  const T0 = NOW;
  r = await post("start", { pin: CODE, player: P2 });
  eq(r.statusCode, 200, "start 200");
  eq(db.games[0].status, "question", "start 後進入 question（開跑）");

  console.log("— 即答 = 1000（窗開前作答不加分也不減分）—");
  NOW = T0 + 300; // 首題窗 T0+300 起 → 窗開一刻作答
  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 1 });
  eq(r.out.correct, true, "P1 q0 答對");
  eq(r.out.points, 1000, "P1 q0 即答 = 1000（base 上限）");
  eq(r.out.streak, 1, "P1 streak 1");
  eq(r.out.done, false, "尚未完成");

  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 2 });
  eq(r.out.already, true, "重複作答 → already");

  console.log("— 窗內中段作答比例計分；同題各自計分 —");
  NOW = T0 + 2800; // P2 於剩 2.5s 作答
  r = await post("answer", { pin: CODE, player: P2, index: 0, option: 1 });
  eq(r.out.correct, true, "P2 q0 也答對（獨立計分）");
  eq(r.out.points, 700, "P2 q0 = round((400+600×0.5)×1.0) = 700");

  console.log("— feedback 視角（節奏 0.9s）—");
  NOW = T0 + 400;
  r = await state(CODE, P1);
  eq(r.out.status, "feedback", "作答後進入 feedback");
  eq(r.out.index, 0, "feedback 題號 0");
  eq(r.out.correct, 1, "feedback 提供正解");
  eq(r.out.me.points, 1000, "me 本題得分");
  ok(Date.parse(r.out.feedbackEndsAt) - NOW === 800, "feedbackEndsAt = 作答 +600+300（beat）");

  console.log("— 鏈式時間窗：下一題由解算點 +900 起（計時誠實）—");
  NOW = T0 + 1500; // P1 feedback 結束（300+900=1200）→ question；P2（2800 答）尚未發生
  r = await state(CODE, P1);
  eq(r.out.status, "question", "P1 推進到 q1");
  eq(r.out.index, 1, "P1 index 1");
  ok(!("correct" in r.out), "question 階段不洩漏 correct");
  ok(Date.parse(r.out.startedAt) - NOW === -300, "startedAt = 作答點 +900（T0+1200）");
  ok(Date.parse(r.out.endsAt) - NOW === 4700, "endsAt = startedAt + 5000");
  ok(Date.parse(r.out.acceptsUntil) - NOW === 5700, "acceptsUntil = endsAt + grace 1000");
  const bP1 = r.out.board.find((x) => x.isMe), bP2 = r.out.board.find((x) => x.name === "小美");
  eq(bP1.curQ, 1, "board：P1 當前題號 1");
  eq(bP2.curQ, 0, "board：P2 當前題號 0");

  console.log("— 連擊倍率 —");
  NOW = T0 + 3200; // P1 q1 窗 1200..6200 → 剩 3000
  r = await post("answer", { pin: CODE, player: P1, index: 1, option: 1 });
  eq(r.out.points, 836, "P1 q1 = round((400+600×0.6)×1.1) = 836");
  eq(r.out.streak, 2, "P1 streak 2");

  console.log("— 答錯 0 分、streak 歸零 —");
  NOW = T0 + 5200; // P2 q1 窗 = 2800+900 → 3700..8700
  r = await post("answer", { pin: CODE, player: P2, index: 1, option: 0 });
  eq(r.out.correct, false, "P2 q1 答錯");
  eq(r.out.points, 0, "答錯 0 分");
  eq(r.out.streak, 0, "streak 歸零");

  console.log("— 逾時自動跳題：未作答也前進 —");
  NOW = T0 + 6400; // P3 q0 窗 300..5300，accept till 6300 → 已逾時，beat 中
  r = await state(CODE, P3);
  eq(r.out.status, "feedback", "逾時 → feedback（時間到）");
  eq(r.out.index, 0, "逾時題號 0");
  eq(r.out.me.option, null, "未作答 option null");
  eq(r.out.me.points, 0, "逾時 0 分");
  ok(r.out.timeout === true, "標記 timeout");
  ok(Date.parse(r.out.feedbackEndsAt) - NOW === 800, "beat 至 逾時點 +900");

  NOW = T0 + 7300; // beat 結束 → 前進到 q1
  r = await state(CODE, P3);
  eq(r.out.status, "question", "逾時後自動前進到 q1");
  eq(r.out.index, 1, "P3 index 1");
  eq(r.out.me.streak, 0, "逾時中斷連擊");
  ok(Date.parse(r.out.startedAt) - NOW === -100, "新窗起點 = 逾時點 +900");

  console.log("— 逾時後作答舊題 → 時間已到 —");
  r = await post("answer", { pin: CODE, player: P3, index: 0, option: 1 });
  eq(r.statusCode, 400, "逾時題作答 → 400 時間已到");

  console.log("— 逾時重設連擊後重新累積 —");
  NOW = T0 + 7400; // P3 q1 窗 7200..12200
  r = await post("answer", { pin: CODE, player: P3, index: 1, option: 1 });
  eq(r.out.points, 976, "P3 q1 = round((400+600×0.96)×1.0) = 976（連擊已重設）");
  eq(r.out.streak, 1, "P3 streak 重新累積");

  console.log("— grace 內作答 = 400 下限（不會『答對 0 分』）—");
  NOW = T0 + 13700; // P3 q2 窗 = 7400+900 → 8300..13300，accept till 14300
  r = await post("answer", { pin: CODE, player: P3, index: 2, option: 1 });
  eq(r.out.correct, true, "P3 q2 答對（逾計時窗但 grace 內）");
  eq(r.out.points, 440, "grace 內 = 400×1.1 = 440");
  eq(r.out.done, true, "P3 完成");

  console.log("— 跑完成／全員完成結算 —");
  NOW = T0 + 5000; // P1 q2 窗 = 3200+900 → 4100..9100
  r = await post("answer", { pin: CODE, player: P1, index: 2, option: 1 });
  eq(r.out.points, 1070, "P1 q2 = round((400+600×0.82)×1.2) = 1070");
  eq(r.out.done, true, "P1 完成");
  eq(r.out.score, 2906, "P1 總分 1000+836+1070");

  NOW = T0 + 7000; // P2 q2 窗 = 5200+900 → 6100..11100
  r = await post("answer", { pin: CODE, player: P2, index: 2, option: 1 });
  eq(r.out.points, 892, "P2 q2 = round((400+600×0.82)×1.0) = 892");
  eq(r.out.done, true, "P2 完成");

  r = await state(CODE, P1);
  eq(r.out.status, "finished", "P1 跑完成 → finished");
  eq(r.out.gameEnded, false, "P3 未完成 → gameEnded false");
  eq(db.games[0].status, "question", "場次仍在進行");

  // P3 最後一題（grace 內）→ 全員完成（beat 亦結束）→ ended
  NOW = T0 + 14601;
  r = await state(CODE, P1);
  eq(r.out.gameEnded, true, "全員完成 → gameEnded true");
  eq(r.out.result, "win", "P1 勝");
  eq(r.out.standings[0].score, 2906, "榜首 2906");
  eq(db.games[0].status, "ended", "games.status → ended");

  console.log("— 邊界 —");
  r = await post("answer", { pin: CODE, player: P1, index: 2, option: 1 });
  eq(r.statusCode, 400, "完成後作答 → 400");
  r = await state(CODE, "");
  eq(r.statusCode, 200, "空 player state → 200（不 500）");
  eq(r.out.me, null, "空 player → me null");
  r = await post("join", { code: CODE, name: "小新" });
  eq(r.statusCode, 400, "ended 後加入 → 400");

  console.log("— 全域期限：AFK 玩家不令場次卡死 —");
  const CODE2 = "135799";
  r = await post("create", { code: CODE2, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  const Q1P1 = r.out.playerId;
  const Q1P2 = (await post("join", { code: CODE2, name: "小美" })).out.playerId;
  await post("start", { pin: CODE2, player: Q1P1 });
  // 期限 = start + 3×(5000+1000+600+300) + 15000 = +35700
  NOW += 35701;
  r = await state(CODE2, Q1P2);
  eq(r.out.status, "finished", "逾全域期限 → finished");
  eq(r.out.gameEnded, true, "gameEnded true");
  eq(db.games[1].status, "ended", "期限觸發 status ended");

  console.log("— admin：對戰記錄 —");
  let ar = await adminCall("/api/admin?op=duel-games");
  const row = (ar.out.rows || []).find((x) => String(x.pin) === CODE);
  ok(!!row, "對戰出現在記錄列表");
  eq(row.status, "ended", "記錄狀態 ended");
  eq(row.players[0].score, 2906, "榜首分數");

  ar = await adminCall("/api/admin?op=duel-report&pin=" + CODE);
  eq(ar.out.review.length, 3, "report 逐題回顧 3 題");
  eq(ar.out.review[0].picks.length, 3, "report 含所有玩家 pick");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("測試異常：", e); process.exit(1); });

/* admin helper（檔尾宣告以保持主流程可讀） */
async function adminCall(url) {
  const r = res();
  const fakeReq = req("GET", url);
  fakeReq.headers["x-admin-user"] = "admin";
  fakeReq.headers["x-admin-pass"] = "test-pass";
  await adminApi(fakeReq, r);
  return r;
}
