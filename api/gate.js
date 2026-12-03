// /api/gate — 競賽模擬／Play 遊戲模式通行證 API
//   POST   { password } — 驗證密碼 → 設定通行證 cookie（24 小時，5 次／分鐘／IP）
//   DELETE            — 登出：清除 cookie
// 與資源庫（/api/library）共用同一組機制：
//   · 密碼 = LIBRARY_PASSWORD（資源庫 PDF 密碼）——一個密碼通行全站限定區
//   · 憑證 = lib/library-token.js issueToken()（HMAC-SHA256，與資源庫 token 完全相同）
//   · cookie agk-game-token 供 middleware.js 驗證；回傳 token 供 gate.html 寫入
//     sessionStorage「agkLibToken」，令資源庫同時解鎖（同一密碼、同一憑證）
"use strict";
const crypto = require("crypto");
const { readBody, json } = require("../lib/admin-util");
const { rateLimit } = require("../lib/game-util");
const { issueToken, TTL_MS } = require("../lib/library-token");

const COOKIE = "agk-game-token";

/* ---------- POST：密碼驗證 ---------- */
async function handleVerify(req, res) {
  const LIBRARY_PASSWORD = process.env.LIBRARY_PASSWORD || "";
  if (!LIBRARY_PASSWORD) {
    json(res, 500, { error: "伺服器未設定 LIBRARY_PASSWORD 環境變數，請於 Vercel 專案設定後重新部署。" });
    return;
  }
  if (!process.env.SUPABASE_SERVICE_KEY) {
    json(res, 500, { error: "伺服器未設定 SUPABASE_SERVICE_KEY 環境變數。" });
    return;
  }
  if (!rateLimit(req, 5, 60000)) { json(res, 429, { error: "嘗試次數過多，請一分鐘後再試。" }); return; }

  const body = await readBody(req);
  const pass = String(body.password || "");
  const a = Buffer.from(pass);
  const b = Buffer.from(LIBRARY_PASSWORD);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) { json(res, 401, { error: "密碼不正確。" }); return; }

  const token = issueToken();
  res.setHeader("Set-Cookie",
    COOKIE + "=" + token + "; Path=/; Max-Age=" + Math.floor(TTL_MS / 1000) +
    "; HttpOnly; Secure; SameSite=Lax");
  json(res, 200, { ok: true, token, expiresIn: Math.floor(TTL_MS / 1000) });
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
