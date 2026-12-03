// /api/gate — 競賽模擬／Play 遊戲模式通行證 API
//   POST   { password } — 驗證密碼 → 設定 HttpOnly 簽名 cookie（7 天，5 次／分鐘／IP）
//   DELETE            — 登出：清除 cookie
// 安全規則（與 /api/library 同一套路）：
//   · 密碼只存於環境變數 GAME_PASSWORD，永不進入前端程式碼
//   · 比對用 timing-safe；簽名用 HMAC-SHA256（GAME_TOKEN_SECRET，缺省退回 SUPABASE_SERVICE_KEY）
//   · middleware.js 在 Edge 端驗證 cookie，未登入時根本不會送出頁面／題庫檔
"use strict";
const crypto = require("crypto");
const { readBody, json } = require("../lib/admin-util");
const { rateLimit } = require("../lib/game-util");

const COOKIE = "agk-game-token";
const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天

function secret() {
  return process.env.GAME_TOKEN_SECRET || process.env.SUPABASE_SERVICE_KEY || "";
}
function sign(exp) {
  return crypto.createHmac("sha256", secret()).update("gate:" + exp).digest("hex");
}
function issueToken() {
  const exp = Date.now() + TTL_MS;
  return exp + "." + sign(exp);
}

/* ---------- POST：密碼驗證 ---------- */
async function handleVerify(req, res) {
  const GAME_PASSWORD = process.env.GAME_PASSWORD || "";
  if (!GAME_PASSWORD) {
    json(res, 500, { error: "伺服器未設定 GAME_PASSWORD 環境變數，請於 Vercel 專案設定後重新部署。" });
    return;
  }
  if (!secret()) {
    json(res, 500, { error: "伺服器未設定 GAME_TOKEN_SECRET（或 SUPABASE_SERVICE_KEY）環境變數。" });
    return;
  }
  if (!rateLimit(req, 5, 60000)) { json(res, 429, { error: "嘗試次數過多，請一分鐘後再試。" }); return; }

  const body = await readBody(req);
  const pass = String(body.password || "");
  const a = Buffer.from(pass);
  const b = Buffer.from(GAME_PASSWORD);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) { json(res, 401, { error: "密碼不正確。" }); return; }

  res.setHeader("Set-Cookie",
    COOKIE + "=" + issueToken() + "; Path=/; Max-Age=" + Math.floor(TTL_MS / 1000) +
    "; HttpOnly; Secure; SameSite=Lax");
  json(res, 200, { ok: true, expiresIn: Math.floor(TTL_MS / 1000) });
}

/* ---------- DELETE：登出 ---------- */
function handleLogout(res) {
  res.setHeader("Set-Cookie", COOKIE + "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  json(res, 200, { ok: true });
}

module.exports = async (req, res) => {
  if (req.method !== "POST" && req.method !== "DELETE") { json(res, 405, { error: "Method not allowed" }); return; }
  try {
    if (req.method === "DELETE") { handleLogout(res); return; }
    await handleVerify(req, res);
  } catch (err) {
    json(res, 500, { error: "伺服器錯誤：" + String(err && err.message || err) });
  }
};
