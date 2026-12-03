// 遊戲通行證 cookie（HMAC-SHA256）
// 與 lib/library-token 同一格式，但簽名金鑰獨立：
//   GATE_TOKEN_SECRET —— 必須是「非 Sensitive」環境變數，
//   因為 middleware.js 在 Edge 執行，讀不到 Sensitive 變數。
// 密碼本身 = LIBRARY_PASSWORD（資源庫密碼），永不進入前端程式碼。
"use strict";

const crypto = require("crypto");

const COOKIE = "agk-game-token";
const TTL_MS = 24 * 60 * 60 * 1000; // 24 小時（與資源庫 token 一致）

function secret() {
  return process.env.GATE_TOKEN_SECRET || "";
}

function sign(exp) {
  return crypto.createHmac("sha256", secret()).update("gate:" + exp).digest("hex");
}

function issueToken() {
  if (!secret()) return "";
  const exp = Date.now() + TTL_MS;
  return exp + "." + sign(exp);
}

function verifyToken(token) {
  if (!secret()) return false;
  const m = /^(\d{10,15})\.([0-9a-f]{64})$/.exec(String(token || ""));
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const a = Buffer.from(m[2]);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setCookieHeader(token) {
  return COOKIE + "=" + token + "; Path=/; Max-Age=" + Math.floor(TTL_MS / 1000) +
    "; HttpOnly; Secure; SameSite=Lax";
}

module.exports = { COOKIE, TTL_MS, issueToken, verifyToken, setCookieHeader };
