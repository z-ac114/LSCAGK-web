// middleware.js — 競賽模擬／Play 遊戲模式通行證（Vercel Edge Middleware）
// 攔截 /competition*、/play*、/api/bank*、/api/duel*：
//   · 未持有效通行證 cookie 時，頁面／題庫 JS／圖片一律不會被送出（fail-closed）
//   · 頁面請求 → 307 轉跳 /gate.html?next=…；API 請求 → 401 JSON
// 通行證：HMAC-SHA256("gate:"+exp)，金鑰 GATE_TOKEN_SECRET（須為非 Sensitive 環境變數，
// Edge Middleware 讀不到 Sensitive 變數——SUPABASE_SERVICE_KEY 不可用於此）。
// 密碼 = LIBRARY_PASSWORD，由 /api/library 與 /api/gate 簽發。
// 注意：只用標準 Request／Response API（nextUrl／NextResponse／cookies 僅 Next.js 可用）。
export const config = {
  matcher: ["/competition/:path*", "/play/:path*", "/api/bank/:path*", "/api/duel/:path*", "/study/:path*"],
};

const COOKIE = "agk-game-token";

function secretBytes() {
  return new TextEncoder().encode(process.env.GATE_TOKEN_SECRET || "");
}

async function sign(exp) {
  const key = await crypto.subtle.importKey(
    "raw", secretBytes(), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("gate:" + exp));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function verifyToken(token) {
  const m = /^(\d{10,15})\.([0-9a-f]{64})$/.exec(String(token || ""));
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  return safeEqual(m[2], await sign(exp));
}

function readCookie(req, name) {
  const header = req.headers.get("cookie") || "";
  const m = new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(header);
  return m ? m[1] : "";
}

function gateRedirect(url) {
  const login = new URL("/gate.html", url);
  login.searchParams.set("next", url.pathname + (url.search || ""));
  return Response.redirect(login, 307);
}

function gate401() {
  return new Response(JSON.stringify({ error: "請先輸入遊戲密碼。" }), {
    status: 401,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default async function middleware(req) {
  const url = new URL(req.url);
  const isApi = url.pathname.startsWith("/api/");
  try {
    const ok = await verifyToken(readCookie(req, COOKIE));
    if (ok) return; // 放行
  } catch (e) {
    // 驗證出錯 → 一律當作未登入（fail-closed），絕不 500
  }
  return isApi ? gate401() : gateRedirect(url);
}
