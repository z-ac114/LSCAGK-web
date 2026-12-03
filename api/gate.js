// /api/gate — 競賽模擬／Play 遊戲模式通行證 API
//   POST(JSON)    { password } — 驗證 → 200 JSON（供 fetch 使用）
//   POST(form)    password + next — 驗證 → 303 轉跳 next（瀏覽器原生表單，
//                 Set-Cookie 於頂層導覽回應設定，對 Firefox 系瀏覽器最可靠）
//   DELETE        — 登出：清除 cookie
// 表單模式錯誤一律 303 轉回 /gate.html?next=…&e=<代碼>，由頁面顯示訊息：
//   e=1 密碼不正確  e=2 次數過多  e=3 伺服器設定不完整
// 安全：密碼 = LIBRARY_PASSWORD；cookie 由 lib/gate-token.js 簽發（GATE_TOKEN_SECRET）；
//       next 僅接受同站路徑（防 open redirect）。
"use strict";
const crypto = require("crypto");
const { readBody, json } = require("../lib/admin-util");
const { rateLimit } = require("../lib/game-util");
const { COOKIE, issueToken, setCookieHeader } = require("../lib/gate-token");

function safeNext(v) {
  const s = String(v || "");
  if (!/^\/(?!\/)/.test(s) || s.indexOf("\\") !== -1) return "/";
  return s;
}

/* 讀取 JSON 或 urlencoded body */
function parseBody(req) {
  const ct = String(req.headers["content-type"] || "");
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e5) req.destroy();
    });
    req.on("end", () => {
      try {
        if (/urlencoded/i.test(ct)) {
          const sp = new URLSearchParams(data);
          const o = {};
          for (const [k, v] of sp) o[k] = v;
          resolve(o);
        } else {
          resolve(data ? JSON.parse(data) : {});
        }
      } catch (e) { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

/* ---------- 表單模式：錯誤轉回 gate 頁 ---------- */
function formError(res, next, code) {
  const url = new URL("/gate.html", "https://gate.local");
  url.searchParams.set("next", safeNext(next));
  url.searchParams.set("e", String(code));
  res.setHeader("Location", url.pathname + "?" + url.searchParams.toString());
  json(res, 303, { ok: false });
}

/* ---------- POST：密碼驗證 ---------- */
async function handleVerify(req, res) {
  const LIBRARY_PASSWORD = process.env.LIBRARY_PASSWORD || "";
  const body = await parseBody(req);
  const isForm = String(req.headers["content-type"] || "").toLowerCase().includes("urlencoded");
  const next = safeNext(body.next || "/");

  if (!LIBRARY_PASSWORD) {
    if (isForm) return formError(res, next, 3);
    json(res, 500, { error: "伺服器未設定 LIBRARY_PASSWORD 環境變數，請於 Vercel 專案設定後重新部署。" });
    return;
  }
  if (!process.env.GATE_TOKEN_SECRET) {
    if (isForm) return formError(res, next, 3);
    json(res, 500, { error: "伺服器未設定 GATE_TOKEN_SECRET 環境變數（須為非 Sensitive、所有環境可用），請設定後重新部署。" });
    return;
  }
  if (!rateLimit(req, 5, 60000)) {
    if (isForm) return formError(res, next, 2);
    json(res, 429, { error: "嘗試次數過多，請一分鐘後再試。" });
    return;
  }

  const pass = String(body.password || "");
  const a = Buffer.from(pass);
  const b = Buffer.from(LIBRARY_PASSWORD);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    if (isForm) return formError(res, next, 1);
    json(res, 401, { error: "密碼不正確。" });
    return;
  }

  res.setHeader("Set-Cookie", setCookieHeader(issueToken()));
  if (isForm) {
    res.setHeader("Location", next);
    json(res, 303, { ok: true });
  } else {
    json(res, 200, { ok: true, expiresIn: 86400 });
  }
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
