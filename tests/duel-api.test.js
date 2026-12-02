// duel-api.test.js — /api/duel 全流程測試（in-memory fake sb()，無需 Supabase）
// 執行：node tests/duel-api.test.js
// 修訂 2：獨立作答跑道——各玩家自行推進、同一題各自計分、
//         base 1000→400 計分、feedback 鏈式時間窗、6 位數字對戰碼、跑完成／全域期限結算。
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
/* spq = 5s → 窗長 5000、寬限 min(2000, 1000) = 1000、FEEDBACK_MS = 1600（與實作一致） */

/* ---------- admin duel-games / duel-report ---------- */
async function adminCall(url) {
  const r = res();
  const fakeReq = req("GET", url);
  fakeReq.headers["x-admin-user"] = "admin";
  fakeReq.headers["x-admin-pass"] = "test-pass";
  await adminApi(fakeReq, r);
  return r;
}

(async () => {
  console.log("— 6 位數對戰碼：create / join —");
  let r = await post("create", { code: "12ab34", name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 400, "非 6 位數字對戰碼 → 400");
  r = await post("create", { code: "12345", name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 400, "5 位數對戰碼 → 400");

  r = await post("create", { code: CODE, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 200, "create 200");
  const P1 = r.out.playerId;
  ok(P1 && P1.length === 36, "create 回傳 playerId");
  eq(r.out.pin, CODE, "pin = 對戰碼本身");

  r = await post("create", { code: CODE, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 409, "同對戰碼重建 → 409");

  r = await post("join", { code: "abc", name: "小美" });
  eq(r.statusCode, 400, "非法對戰碼加入 → 400");
  r = await post("join", { code: "999999", name: "小美" });
  eq(r.statusCode, 404, "未知對戰碼加入 → 404");
  r = await post("join", { code: CODE, name: "阿明" });
  eq(r.statusCode, 400, "同名加入 → 400");

  r = await post("join", { code: CODE, name: "小美" });
  eq(r.statusCode, 200, "join 200");
  const P2 = r.out.playerId;
  r = await post("join", { code: CODE, name: "小華" });
  eq(r.statusCode, 200, "第三人加入 200");
  const P3 = r.out.playerId;

  console.log("— start / lobby —");
  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 1 });
  eq(r.statusCode, 400, "開跑前作答 → 400");

  r = await post("start", { pin: CODE, player: P2 });
  eq(r.statusCode, 200, "非建立者也可開始");
  eq(db.games[0].status, "question", "start 後進入 question（開跑）");
  ok(Date.parse(db.games[0].q_started_at) - NOW === 0, "q_started_at = now");
  r = await post("start", { pin: CODE, player: P1 });
  eq(r.out.already, true, "重複 start → already");

  console.log("— 獨立跑道：P1 答對 q0 不影響 P2 —");
  NOW += 500; // P1 於 4.5s 剩餘時作答
  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 1 });
  eq(r.out.correct, true, "P1 q0 答對");
  eq(r.out.points, 940, "P1 q0 = round((400+600×0.9)×1.0) = 940");
  eq(r.out.streak, 1, "P1 streak 1");
  eq(r.out.score, 940, "回應含最新總分");
  eq(r.out.done, false, "尚未完成");

  r = await post("answer", { pin: CODE, player: P1, index: 0, option: 2 });
  eq(r.out.already, true, "重複作答 → already");

  r = await state(CODE, P2);
  eq(r.statusCode, 200, "state 200");
  eq(r.out.status, "question", "P1 已作答，P2 仍是 question（互不等待）");
  eq(r.out.index, 0, "P2 index 0");
  eq(r.out.q, "1+1=?", "P2 題目內文");
  ok(!("correct" in r.out), "question 階段不洩漏 correct");
  const bAt = r.out.board.find((x) => x.isMe), bP1 = r.out.board.find((x) => !x.isMe);
  eq(bP1.score, 940, "board 顯示 P1 即時分數");
  eq(bP1.curQ, 0, "P1 剛作答（feedback 期間）→ 當前題號 0");
  eq(bAt.curQ, 0, "P2 當前題號 0");

  NOW += 100; // t0+600：P2 也答 q0——同一題兩人皆可作答、各自計分
  r = await post("answer", { pin: CODE, player: P2, index: 0, option: 1 });
  eq(r.out.correct, true, "P2 q0 也答對（獨立計分）");
  eq(r.out.points, 928, "P2 q0 = round((400+600×0.88)×1.0) = 928");

  console.log("— feedback 視角 —");
  NOW += 100; // t0+700
  r = await state(CODE, P1);
  eq(r.out.status, "feedback", "作答後進入 feedback");
  eq(r.out.index, 0, "feedback 題號 0");
  eq(r.out.correct, 1, "feedback 提供正解");
  eq(r.out.me.points, 940, "me 本題得分");
  eq(r.out.me.option, 1, "me 選項");
  ok(Date.parse(r.out.feedbackEndsAt) - NOW === 1400, "feedbackEndsAt = 作答時間 + 1600");

  console.log("— 鏈式時間窗：P1 前進到 q1 —");
  NOW += 1451; // t0+2151：P1 feedback 結束（t0+2100）；P2 feedback 至 t0+2200 未結束
  r = await state(CODE, P1);
  eq(r.out.status, "question", "P1 推進到 q1");
  eq(r.out.index, 1, "P1 index 1");
  const p1q1Ends = Date.parse(r.out.endsAt);
  eq(p1q1Ends - NOW, 4949, "q1 窗 = P1 q0 作答(t0+500)+1600+5000 = t0+7100（剩 4949）");
  const bP1b = r.out.board.find((x) => x.isMe), bP2b = r.out.board.find((x) => !x.isMe && x.name === "小美");
  eq(bP1b.curQ, 1, "board：P1 當前題號 1");
  eq(bP2b.curQ, 0, "board：P2 仍在 feedback（題號 0）");

  console.log("— 連擊倍率 —");
  NOW += 849; // t0+3000
  r = await post("answer", { pin: CODE, player: P1, index: 1, option: 1 });
  eq(r.out.points, 981, "P1 q1 = round((400+600×0.82)×1.1) = 981");
  eq(r.out.streak, 2, "P1 streak 2");

  console.log("— 逾窗計分：寬限內 400 下限、逾寬限 0 分 —");
  // P2 q1 窗 = t0+600+1600 → t0+7200
  NOW += 4199; // t0+7199：最後一刻
  r = await post("answer", { pin: CODE, player: P2, index: 1, option: 0 });
  eq(r.out.correct, false, "P2 q1 答錯");
  eq(r.out.points, 0, "答錯 0 分");

  // P3 尚未作答：q0 窗 = t0 → t0+5000
  NOW += 3800; // t0+10999…（先跳到 P3 q0 最後一刻之後）改以明確時點測：
  NOW = 1730000000000 + 4999; // t0+4999：P3 q0 最後一刻
  r = await post("answer", { pin: CODE, player: P3, index: 0, option: 1 });
  eq(r.out.correct, true, "P3 q0 答對");
  eq(r.out.points, 400, "最後一刻答對 = 400（base 下限）");

  // P3 q1 窗 = t0+4999+1600 → t0+11599；逾寬限（1000）作答 → 0 分
  NOW = 1730000000000 + 11599 + 1500;
  r = await post("answer", { pin: CODE, player: P3, index: 1, option: 1 });
  eq(r.out.correct, true, "P3 q1 答對（逾窗但獲接受）");
  eq(r.out.points, 0, "逾寬限作答 → 0 分");

  console.log("— 寬限內（逾窗 <1s）→ base 400 —");
  // P2 q2 窗 = t0+7199+1600 → t0+13799；P2 streak：q0✓ q1✗ → 0
  NOW = 1730000000000 + 13799 + 400;
  r = await post("answer", { pin: CODE, player: P2, index: 2, option: 1 });
  eq(r.out.correct, true, "P2 q2 答對");
  eq(r.out.points, 400, "逾窗 0.4s（寬限內）答對 = 400");

  console.log("— P1 跑完成（他人仍在作答）—");
  NOW = 1730000000000 + 5000; // P1 q2 窗 = t0+3000+1600 → t0+9600；剩 4600
  r = await post("answer", { pin: CODE, player: P1, index: 2, option: 1 });
  eq(r.out.correct, true, "P1 q2 答對");
  eq(r.out.points, 1142, "P1 q2 = round((400+600×0.92)×1.2) = 1142");
  eq(r.out.done, true, "回應 done = true");
  eq(r.out.score, 3063, "P1 總分 940+981+1142 = 3063");

  r = await state(CODE, P1);
  eq(r.out.status, "finished", "P1 跑完成 → finished");
  eq(r.out.gameEnded, false, "其他人未完成 → gameEnded false");
  eq(r.out.standings[0].name, "阿明", "榜首排序");
  eq(r.out.standings[0].score, 3063, "榜首分數");
  eq(r.out.review.length, 3, "逐題回顧 3 題");
  eq(db.games[0].status, "question", "場次仍在進行（P2/P3 未完成）");

  r = await post("answer", { pin: CODE, player: P1, index: 2, option: 1 });
  eq(r.statusCode, 400, "跑完成後再作答 → 400");

  console.log("— 全員完成 → ended —");
  // P3 q2 窗 = t0+11709+1600 → t0+18309
  NOW = 1730000000000 + 14000;
  r = await post("answer", { pin: CODE, player: P3, index: 2, option: 1 });
  eq(r.out.done, true, "P3 完成");
  r = await state(CODE, P1);
  eq(r.out.gameEnded, true, "全員完成 → gameEnded true");
  eq(db.games[0].status, "ended", "games.status → ended");
  eq(r.out.result, "win", "P1 勝");

  console.log("— 終局後 —");
  r = await post("answer", { pin: CODE, player: P3, index: 0, option: 1 });
  eq(r.statusCode, 400, "ended 後作答 → 400");
  r = await post("join", { code: CODE, name: "小新" });
  eq(r.statusCode, 400, "ended 後加入 → 400");

  console.log("— 全域期限：AFK 玩家不令場次卡死 —");
  const CODE2 = "135799";
  r = await post("create", { code: CODE2, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  const Q1P1 = r.out.playerId;
  await post("join", { code: CODE2, name: "小美" });
  const Q1P2res = await post("join", { code: CODE2, name: "小華" });
  const Q1P2 = Q1P2res.out.playerId;
  await post("start", { pin: CODE2, player: Q1P1 });
  // 期限 = start + 3×(5000+1000+1600) + 15000 = start + 37800
  NOW += 37801;
  r = await state(CODE2, Q1P2);
  eq(r.out.status, "finished", "逾全域期限 → finished（未答題顯示未答）");
  eq(r.out.gameEnded, true, "gameEnded true");
  eq(db.games[1].status, "ended", "期限觸發 status ended");

  console.log("— 邊界 —");
  r = await post("answer", { pin: CODE, player: "not-a-uuid", index: 0, option: 0 });
  eq(r.statusCode, 400, "非法 playerId → 400");
  r = await post("answer", { pin: CODE2, player: Q1P2, index: 5, option: 0 });
  eq(r.statusCode, 400, "ended 後作答 → 400");
  r = await post("start", { pin: CODE, player: P1 });
  eq(r.out.already, true, "ended 後 start → already");

  console.log("— admin：對戰記錄 —");
  let ar = await adminCall("/api/admin?op=duel-games");
  eq(ar.statusCode, 200, "duel-games 200");
  const row = (ar.out.rows || []).find((x) => String(x.pin) === CODE);
  ok(!!row, "對戰出現在記錄列表");
  eq(row.status, "ended", "記錄狀態 ended");
  eq(row.players.length, 3, "記錄含三位玩家");
  eq([row.players[0].name, row.players[0].score], ["阿明", 3063], "榜首排序（阿明 3063）");

  ar = await adminCall("/api/admin?op=duel-report&pin=" + CODE);
  eq(ar.statusCode, 200, "duel-report 200");
  eq(ar.out.review.length, 3, "report 逐題回顧 3 題");
  const rq2 = ar.out.review[1];
  eq(rq2.picks.find((p) => p.name === "阿明").option, 1, "report q1 阿明 pick");
  ok(rq2.picks.length >= 3, "report 含所有玩家 pick");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("測試異常：", e); process.exit(1); });
