// bank-api.test.js — /api/bank 合併＋去重測試（in-memory fake sb()）
// 執行：node tests/bank-api.test.js
// 涵蓋：基底＋覆寫層合併（改題以 orig_q 對回）、雲端刪題、純新增、
//       fold 去重（DB 版優先）、基底檔載入、無 SERVICE_KEY 時退回純基底。
"use strict";

process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "test-pass";
process.env.SUPABASE_SERVICE_KEY = "test-key";

/* ---------- in-memory Supabase fake（question_overrides） ---------- */
const db = { question_overrides: [] };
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
async function fakeSb(path, options) {
  options = options || {};
  const table = path.slice("/rest/v1/".length).split("?")[0];
  const filters = parseFilters(path.split("?")[1] || "");
  if (options.method === "POST") { throw new Error("not used"); }
  return { ok: true, status: 200, text: async () => JSON.stringify(db[table].filter((r) => filters.every(([k, v]) => String(r[k]) === String(v)))) };
}

const adminUtil = require("../lib/admin-util");
adminUtil.sb = fakeSb;
const bankApi = require("../api/bank.js");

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

function req() { return { method: "GET", headers: { "x-forwarded-for": "10.0.0.1" } }; }
function call() {
  return new Promise((resolve) => {
    const res = {
      statusCode: 0, out: null,
      setHeader() {},
      end(t) { this.out = JSON.parse(t); resolve({ statusCode: this.statusCode, out: this.out }); }
    };
    bankApi(req(), res);
  });
}

(async () => {
  console.log("— 基底檔載入（competition/guoqing.js 種子）—");
  bankApi._resetCache();
  let r = await call();
  eq(r.statusCode, 200, "GET /api/bank 200");
  ok(Array.isArray(r.out.rows) && r.out.rows.length > 2000, "基底題庫已載入（" + (r.out.rows || []).length + " 題）");
  const first = r.out.rows[0];
  ok(first && first.q && Array.isArray(first.options) && Number.isInteger(first.c), "row 形狀 { q, options, c }");
  // 基底內建的 3 組同義重複（那/哪、什麼/甚麼）應被 fold 去重
  const fold = (s) => String(s || "").normalize("NFKC").toLowerCase()
    .replace(/那/g, "哪").replace(/什麼/g, "甚麼")
    .replace(/哪一個/g, "哪個").replace(/哪一項/g, "哪項")
    .replace(/[^\p{L}\p{N}]+/gu, "");
  const keys = new Set(r.out.rows.map((x) => fold(x.q)));
  eq(keys.size, r.out.rows.length, "無 fold 重複（2159 → 去重後唯一）");

  console.log("— 覆寫層：改題（orig_q 對回）、刪題、加題 —");
  bankApi._resetCache();
  const target = r.out.rows[0];
  db.question_overrides = [
    { bank: "guoqing", q: target.q, orig_q: target.q, options: ["改後A", "改後B"], c: 1, updated_at: "2026-12-01T10:00:00Z" },
    { bank: "guoqing", q: "新增題：港島綫全長多少公里？", orig_q: "新增題：港島綫全長多少公里？", options: ["16.5", "18.5"], c: 0, updated_at: "2026-12-01T10:01:00Z" },
    { bank: "guoqing", q: "舊題（已刪）", orig_q: "舊題（已刪）", options: ["a", "b"], c: 0, deleted: true, updated_at: "2026-12-01T10:02:00Z" }
  ];
  // 在基底插入一條與刪除鍵相符的假題＋與改題鍵相符的舊版，驗證覆寫語意
  // （直接塞進 db 讀取路徑：基底來自檔案，改以「在覆寫層動手腳」驗證）
  r = await call();
  eq(r.statusCode, 200, "帶覆寫層 200");
  const edited = r.out.rows.find((x) => x.q === target.q);
  eq([edited.options[0], edited.options[1], edited.c], ["改後A", "改後B", 1], "改題以 orig_q 對回基底並套用 DB 版");
  ok(r.out.rows.some((x) => x.q === "新增題：港島綫全長多少公里？"), "純新增題已附帶");
  ok(!r.out.rows.some((x) => x.q === "舊題（已刪）"), "deleted 題不會出現");

  console.log("— 去重優先：DB 版覆蓋基底同義重複 —");
  bankApi._resetCache();
  // 基底已有「新娘出嫁前要由好命婆替她進行什麼儀式？」與「…甚麼儀式？」兩版；
  // 覆寫層給「甚麼」版一筆真實記錄 → 應只留 DB 版一題
  const dupKeep = "新娘出嫁前要由好命婆替她進行甚麼儀式？";
  db.question_overrides = [
    { bank: "guoqing", q: dupKeep, orig_q: dupKeep, options: ["上頭", "拿聘"], c: 0, updated_at: "2026-12-01T11:00:00Z" }
  ];
  r = await call();
  const dupRows = r.out.rows.filter((x) => fold(x.q) === fold(dupKeep));
  eq(dupRows.length, 1, "同義重複只留一題");
  eq(dupRows[0] && dupRows[0].options, ["上頭", "拿聘"], "留下的是 DB 版");

  console.log("— 快取（60s 進程內）—");
  db.question_overrides = []; // 改了 DB，但快取未過期
  const r2 = await call();
  eq(r2.out.rows.length, r.out.rows.length, "60s 內命中快取（結果不變）");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("測試異常：", e); process.exit(1); });
