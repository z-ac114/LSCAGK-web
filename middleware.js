// middleware.js — 競賽模擬／Play 遊戲模式通行證（Vercel Edge Middleware）
// 攔截 /competition*、/play*、/api/bank*、/api/duel*：
//   · 未持有效通行證 cookie 時，頁面／題庫 JS／圖片一律不會被送出（fail-closed）
//   · 頁面請求 → 307 轉跳 /gate.html?next=…；API 請求 → 401 JSON
// 通行證：HMAC-SHA256("gate:"+exp)（與 /api/gate 簽發端一致），
// 密碼於 GAME_PASSWORD 環境變數，簽名金鑰 GAME_TOKEN_SECRET（缺省退回 SUPABASE_SERVICE_KEY）。
export const config = {
  matcher: ["/competition/:path*", "/play/:path*", "/api/bank/:path*", "/api/duel/:path*"],
};

const COOKIE = "agk-game-token";

function secretBytes() {
  const s = process.env.GAME_TOKEN_SECRET || process.env.SUPABASE_SERVICE_KEY || "";
  return new TextEncoder().encode(s);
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

export async function verifyToken(token) {
  const m = /^(\d{10,15})\.([0-9a-f]{64})$/.exec(String(token || ""));
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  return safeEqual(m[2], await sign(exp));
}

export default async function middleware(req) {
  const url = req.nextUrl;
  const token = req.cookies.get(COOKIE) ? req.cookies.get(COOKIE).value : "";
  let ok = false;
  try { ok = await verifyToken(token); } catch (e) { ok = false; } // fail-closed
  if (ok) return;

  if (url.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "請先輸入遊戲密碼。" }), {
      status: 401,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const login = new URL("/gate.html", url);
  login.searchParams.set("next", url.pathname + (url.search || ""));
  return NextResponse.redirect(login);
}
