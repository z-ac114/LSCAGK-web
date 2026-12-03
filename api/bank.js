// GET /api/bank — 公開題庫單一來源
//   guoqing 基底（competition/guoqing.js，種子）＋ Supabase question_overrides（bank=guoqing）
//   於伺服器端合併 → 去重（fold 相同保留一題；DB 版優先於基底版）→ 回 { rows: [{ q, options, c, multi?, img? }] }
//   管理後台的每一次改題／刪題／加題都落在 question_overrides，經此端點即時生效；
//   網站（競賽模擬／多人對戰）只認此端點，不再各自抓檔案＋覆寫層。
//   快取：邊緣 s-maxage 60＋stale-while-revalidate 300（改題約 1 分鐘內全站生效）；
//         進程內合併結果快取 60s，Supabase 讀取失敗時退回純基底（可用性優先）。
"use strict";
const fs = require("fs");
const path = require("path");
const { serviceHeaders, sb } = require("../lib/admin-util");
const { rateLimit } = require("../lib/game-util");

const BASE_PATH = path.join(__dirname, "..", "competition", "guoqing.js");
const OVERRIDES_LIMIT = 3000;
const MERGE_TTL = 60000; // 進程內合併結果快取

let baseCache = null;   // 基底題庫（檔案隨部署不變 → 進程內快取一次）
let mergedCache = null; // { at, rows }

/* 與 applyBankOverrideRows（前端）一致的鍵：NFKC、小寫、那/哪與什麼/甚麼合併、去標點空白 */
function foldText(s) {
  return String(s || "").normalize("NFKC").toLowerCase()
    .replace(/那/g, "哪").replace(/什麼/g, "甚麼")
    .replace(/哪一個/g, "哪個").replace(/哪一項/g, "哪項")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function sanitizeRow(item) {
  if (!item || typeof item.q !== "string" || !item.q.trim()) return null;
  const options = Array.isArray(item.options) ? item.options.map((o) => String(o == null ? "" : o)) : null;
  if (!options || options.length < 2 || options.some((o) => !o.trim())) return null;
  let c = typeof item.c === "number" ? item.c : -1;
  // 舊格式：a = 正確答案文字（以正規化比對回索引）
  if ((!Number.isInteger(c) || c < 0 || c >= options.length) && item.a != null) {
    const keys = String(item.a).split(/[；;]/).map((s) => foldText(s)).filter(Boolean);
    const hits = options.map((o) => keys.indexOf(foldText(o)) >= 0 ? 1 : 0);
    const idx = hits.indexOf(1);
    if (idx >= 0 && hits.filter(Boolean).length === 1) c = idx;
  }
  if (!Number.isInteger(c) || c < 0 || c >= options.length) return null;
  const row = { q: item.q.trim(), options, c };
  if (item.multi === true) row.multi = true;
  if (item.img) row.img = String(item.img);
  if (item.fix) row.fix = String(item.fix).slice(0, 500); // 人工審查修訂說明
  return row;
}

/* 基底題庫（種子檔；進程內快取） */
function loadBase() {
  if (baseCache) return baseCache;
  const list = [];
  try {
    const text = fs.readFileSync(BASE_PATH, "utf8");
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (t.indexOf('{"q"') !== 0) continue;
      let obj = null;
      try { obj = JSON.parse(t.replace(/,\s*$/, "")); } catch (e) { obj = null; }
      const row = sanitizeRow(obj);
      if (row) list.push(row);
    }
  } catch (e) { /* 檔案缺席 → 純覆寫層 */ }
  baseCache = list;
  return list;
}

/* 合併：覆寫層（updated_at.desc，每鍵取最新）套到基底，再以 fold 去重 */
function mergeBank(base, overrides) {
  const latest = {};
  for (const r of overrides) {
    if (!r || !r.q) continue;
    const k = foldText(r.orig_q || r.q);
    if (!latest[k]) latest[k] = r;
  }
  const asRow = (r) => {
    const options = Array.isArray(r.options) ? r.options.map((o) => String(o == null ? "" : o)) : null;
    if (!options || options.length < 2) return null;
    const c = Number.isInteger(r.c) && r.c >= 0 && r.c < options.length ? r.c : 0;
    return { q: String(r.q).trim(), options, c };
  };

  const merged = []; // { row, fromDb }
  const baseKeys = new Set();
  for (const item of base) {
    const k = foldText(item.q);
    baseKeys.add(k);
    const r = latest[k];
    if (r && r.deleted) continue; // 雲端刪題
    const ov = r && !r.deleted ? asRow(r) : null;
    if (ov) merged.push({ row: ov, fromDb: true });
    else merged.push({ row: item, fromDb: false });
  }
  // 純新增（orig_q 對不回基底題）
  for (const k of Object.keys(latest)) {
    const r = latest[k];
    if (r.deleted || baseKeys.has(k)) continue;
    const row = asRow(r);
    if (row && foldText(row.q)) merged.push({ row, fromDb: true });
  }
  // 去重：fold 相同只留一題（DB 版優先於基底版；同源先到先得）
  const seen = new Map();
  const result = [];
  for (const { row, fromDb } of merged) {
    const k = foldText(row.q);
    if (!k) continue;
    if (seen.has(k)) {
      const i = seen.get(k);
      if (fromDb && !result[i].fromDb) result[i] = { row, fromDb };
      continue;
    }
    seen.set(k, result.length);
    result.push({ row, fromDb });
  }
  return result.map((x) => x.row);
}

async function buildBank() {
  const base = loadBase();
  if (!process.env.SUPABASE_SERVICE_KEY) return base;
  const r = await sb("/rest/v1/question_overrides?select=*&bank=eq.guoqing&order=updated_at.desc&limit=" + OVERRIDES_LIMIT, { headers: serviceHeaders() });
  if (!r.ok) return base; // Supabase 失敗 → 純基底（可用性優先）
  let overrides = [];
  try { overrides = JSON.parse(await r.text()); } catch (e) { overrides = []; }
  if (!Array.isArray(overrides)) return base;
  return mergeBank(base, overrides);
}

function respond(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  res.end(JSON.stringify(obj));
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") { respond(res, 405, { error: "Method not allowed" }); return; }
    if (!rateLimit(req, 60, 60000, "bank:get")) { respond(res, 429, { error: "請稍後再試。" }); return; }

    const now = Date.now();
    if (mergedCache && now - mergedCache.at < MERGE_TTL) {
      respond(res, 200, { rows: mergedCache.rows, count: mergedCache.rows.length, cached: true });
      return;
    }
    const rows = await buildBank();
    mergedCache = { at: now, rows };
    respond(res, 200, { rows, count: rows.length });
  } catch (err) {
    respond(res, 500, { error: "伺服器錯誤：" + String(err && err.message || err) });
  }
};

// 測試用：清空進程內快取
module.exports._resetCache = function () { mergedCache = null; baseCache = null; };
// 供管理端（題庫審查）讀取基底題庫（種子檔；含進程內快取）
module.exports._baseBank = loadBase;
