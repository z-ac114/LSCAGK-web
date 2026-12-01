// duel-api.test.js — /api/duel 全流程測試（in-memory fake sb()，無需 Supabase）
// 執行：node tests/duel-api.test.js
// 涵蓋：create/join/start/state/answer、連擊計分、逾時推進、雙方已答即時揭示、
//       question 階段不洩漏正解、雙重推進競爭防護、ended 結算與逐題回顧。
"use strict";

process.env.SUPABASE_SERVICE_KEY = "test-key";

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
    const row = Object.assign({ id: uuid() }, body);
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
const SEED = "test-seed";
const PIN = (() => { // seedPin 同式
  let h = 0x811c9dc5;
  for (const ch of SEED) { h ^= ch.charCodeAt(0); h = (h * 0x01000193) >>> 0; }
  return String(100000 + (h % 900000));
})();

(async () => {
  console.log("— create / join —");
  let r = await post("create", { seed: SEED, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 200, "create 200");
  const P1 = r.out.playerId;
  ok(P1 && P1.length === 36, "create 回傳 playerId");
  eq(r.out.pin, PIN, "pin 由 seed 決定性導出");

  r = await post("create", { seed: SEED, name: "阿明", count: 3, spq: 5, questions: QUESTIONS });
  eq(r.statusCode, 409, "同 seed 重建 → 409");

  r = await post("join", { seed: SEED, name: "阿明" });
  eq(r.statusCode, 400, "同名加入 → 400");
  r = await post("join", { seed: "no-such-seed", name: "小美" });
  eq(r.statusCode, 404, "未知 seed 加入 → 404");

  r = await post("join", { seed: SEED, name: "小美" });
  eq(r.statusCode, 200, "join 200");
  const P2 = r.out.playerId;

  console.log("— start / lobby state —");
  r = await post("answer", { pin: PIN, player: P1, index: 0, option: 1 });
  eq(r.statusCode, 400, "lobby 期間作答 → 400");

  r = await post("start", { pin: PIN, player: P2 });
  eq(r.statusCode, 200, "非建立者也可開始");
  eq(db.games[0].status, "question", "start 後進入 question");
  ok(Date.parse(db.games[0].q_ends_at) - NOW === 5000, "q_ends_at = now + 5s");

  r = await post("start", { pin: PIN, player: P1 });
  eq(r.out.already, true, "重複 start → already");

  console.log("— question state —");
  r = await state(PIN, P1);
  eq(r.statusCode, 200, "state 200");
  eq(r.out.status, "question", "狀態 question");
  eq(r.out.index, 0, "index 0");
  eq(r.out.q, "1+1=?", "題目內文");
  ok(!("correct" in r.out), "question 階段不洩漏 correct");
  ok(Array.isArray(r.out.options) && r.out.options.length === 4, "選項 4 個");
  ok(r.out.me && r.out.me.score === 0 && r.out.me.answered === false, "me 初始");
  eq(r.out.board.length, 2, "board 兩人");
  eq(r.out.endsAt, new Date(NOW + 5000).toISOString(), "endsAt 與伺服器時鐘一致");

  console.log("— answer：計分 + 即時已答指示 —");
  NOW += 500; // 4.5s 剩餘
  r = await post("answer", { pin: PIN, player: P1, index: 0, option: 1 });
  eq(r.out.correct, true, "P1 q0 答對");
  eq(r.out.points, 90, "P1 q0 得分 = round(100×(4500/5000)×1.0) = 90");
  eq(r.out.streak, 1, "P1 streak 1");

  r = await post("answer", { pin: PIN, player: P1, index: 0, option: 1 });
  eq(r.out.already, true, "重複作答 → already");

  r = await state(PIN, P2);
  const meP2 = r.out.board.find((b) => b.isMe), oppP1 = r.out.board.find((b) => !b.isMe);
  eq(meP2.answeredCurrent, false, "P2 尚未作答");
  eq(oppP1.answeredCurrent, true, "P1 已作答（對手指示）");
  eq(oppP1.score, 90, "對手即時分數 90");

  NOW += 500; // 兩人都已答 → 即時揭示
  r = await post("answer", { pin: PIN, player: P2, index: 0, option: 0 });
  eq(r.out.correct, false, "P2 q0 答錯");
  eq(r.out.points, 0, "P2 q0 得分 0");
  eq(db.games[0].status, "reveal", "雙方已答 → 揭示");
  eq(Date.parse(db.games[0].q_ends_at), NOW, "揭示 q_ends_at = 最後作答時間");

  console.log("— reveal —");
  r = await state(PIN, P1);
  eq(r.out.status, "reveal", "狀態 reveal");
  eq(r.out.correct, 1, "reveal 提供正解");
  eq(r.out.me.points, 90, "me 本題得分");
  eq(r.out.picks.length, 2, "picks 兩人");
  const pick1 = r.out.picks.find((p) => p.isMe), pick2 = r.out.picks.find((p) => !p.isMe);
  eq([pick1.option, pick1.correct, pick1.points], [1, true, 90], "P1 pick");
  eq([pick2.option, pick2.correct, pick2.points], [0, false, 0], "P2 pick");

  r = await post("answer", { pin: PIN, player: P2, index: 0, option: 1 });
  eq(r.statusCode, 400, "reveal 期間作答 → 400");

  console.log("— 逾時推進（q1：P2 未作答）—");
  NOW += 2601; // 揭示結束 → 下一題
  r = await state(PIN, P1);
  eq(r.out.status, "question", "推進到 q1");
  eq(r.out.index, 1, "index 1");
  const q1End = Date.parse(r.out.endsAt);
  eq(q1End - NOW, 5000, "q1 新時間窗");

  NOW += 1000; // streak 倍率：本題前連對 1 → ×1.1
  r = await post("answer", { pin: PIN, player: P1, index: 1, option: 1 });
  eq(r.out.points, 88, "P1 q1 = round(100×(4000/5000)×1.1) = 88");
  eq(r.out.streak, 2, "P1 streak 2");

  NOW = q1End + 1; // P2 逾時未答 → 揭示
  r = await state(PIN, P2);
  eq(r.out.status, "reveal", "逾時 → 揭示");
  const p2pick = r.out.picks.find((p) => p.isMe);
  eq(p2pick.option, null, "P2 未作答 pick 為 null");
  ok(r.out.picks.find((p) => p.isMe === false).correct === true, "P1 顯示答對");

  console.log("— q2：雙答競爭（race guard）—");
  NOW += 2601;
  r = await state(PIN, P1);
  eq([r.out.status, r.out.index], ["question", 2], "推進到 q2");

  // 兩人幾乎同時作答最後一題：兩邊都會嘗試「全部已答 → 揭示」的條件式 PATCH
  NOW += 2000;
  const tAnswer = NOW;
  const [ra, rb] = await Promise.all([
    post("answer", { pin: PIN, player: P1, index: 2, option: 1 }),
    post("answer", { pin: PIN, player: P2, index: 2, option: 2 })
  ]);
  eq(ra.out.correct, true, "P1 q2 答對");
  eq(ra.out.points, 72, "P1 q2 = round(100×(3000/5000)×1.2) = 72");
  eq(rb.out.correct, false, "P2 q2 答錯");
  eq(db.games[0].status, "reveal", "q2 進入揭示");
  eq(Date.parse(db.games[0].q_ends_at), tAnswer, "race guard：揭示時間只被寫入一次");
  eq(db.answers.filter((a) => a.q_index === 2).length, 2, "q2 有兩筆作答");

  console.log("— 逾時 vs 雙答推進競爭 —");
  // 模擬兩個輪詢同時看到逾時：第一次 PATCH 後 filter 不再命中，第二次不得重複推進
  NOW += 2601;
  const [s1, s2] = await Promise.all([state(PIN, P1), state(PIN, P2)]);
  eq(s1.out.status, "ended", "最後一題揭示結束 → ended");
  eq(s2.out.status, "ended", "第二輪詢同樣 ended");
  eq(db.games[0].q_index, 2, "q_index 停在最後一題（無過度推進）");

  console.log("— ended 結算 —");
  r = await state(PIN, P1);
  eq(r.out.result, "win", "P1 勝");
  eq(r.out.me.score, 250, "P1 總分 90+88+72 = 250");
  eq(r.out.standings[0].name, "阿明", "榜首排序");
  eq(r.out.review.length, 3, "逐題回顧 3 題");
  eq(r.out.review[1].picks.length, 2, "每題兩個 pick");
  eq(r.out.review[1].picks.find((p) => !p.isMe).option, null, "逾時題 P2 pick null");
  r = await state(PIN, P2);
  eq(r.out.result, "lose", "P2 敗");

  console.log("— 邊界 —");
  r = await post("answer", { pin: PIN, player: "not-a-uuid", index: 0, option: 0 });
  eq(r.statusCode, 400, "非法 playerId → 400");
  r = await post("start", { pin: PIN, player: P1 });
  eq(r.out.already, true, "ended 後 start → already");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("測試異常：", e); process.exit(1); });
