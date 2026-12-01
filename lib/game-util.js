// 遊戲共用工具（供 /api/duel 等使用）
"use strict";

const { sb, serviceHeaders } = require("./admin-util");

async function fetchGame(pin) {
  const r = await sb("/rest/v1/games?select=*&pin=eq." + encodeURIComponent(String(pin)) + "&limit=1", {
    headers: serviceHeaders()
  });
  if (!r.ok) throw new Error("supabase");
  const rows = JSON.parse(await r.text());
  return rows && rows[0];
}

// 簡易速率限制（記憶體版；僅作基本氾洪防護，課室 NAT 後多名玩家共用 IP）
const buckets = new Map();
function clientIp(req) {
  const fwd = String((req.headers && req.headers["x-forwarded-for"]) || "");
  if (fwd) return fwd.split(",")[0].trim();
  return String((req.headers && req.headers["x-real-ip"]) || "unknown");
}
function rateLimit(req, max, windowMs, scope) {
  if (buckets.size > 5000) buckets.clear();
  // 以 scope（端點）+ IP 分桶：否則高頻輪詢（state）會吃掉 create／join 的限額
  const key = (scope ? scope + ":" : "") + clientIp(req);
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.count++;
  return b.count <= max;
}

function sanitizeQuestion(q) {
  if (!q || typeof q.q !== "string" || !q.q.trim()) return null;
  const options = Array.isArray(q.options) ? q.options.map((o) => String(o == null ? "" : o).slice(0, 120)) : null;
  if (!options || options.length < 2 || options.length > 6 || options.some((o) => !o.trim())) return null;
  const c = Number(q.c);
  if (!Number.isInteger(c) || c < 0 || c >= options.length) return null;
  return { q: q.q.trim().slice(0, 400), options, c };
}

module.exports = { fetchGame, sanitizeQuestion, rateLimit };
