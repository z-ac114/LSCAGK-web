// duel-server.js — 本地測試伺服器：靜態檔 + /api/duel（in-memory，與 api/duel.js 同一模組）
// 執行：node tests/duel-server.js [port]   （瀏覽器整合測試用）
"use strict";

process.env.SUPABASE_SERVICE_KEY = "test-key";
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "test-pass";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

/* in-memory Supabase fake（與 tests/duel-api.test.js 相同） */
const db = { games: [], players: [], answers: [], question_overrides: [] };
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
async function fakeSb(p, options) {
  options = options || {};
  const qIdx = p.indexOf("?");
  const table = p.slice("/rest/v1/".length, qIdx === -1 ? undefined : qIdx);
  const filters = qIdx === -1 ? [] : parseFilters(p.slice(qIdx + 1));
  const body = options.body ? JSON.parse(options.body) : null;
  const representation = /return=representation/.test(String((options.headers || {}).Prefer || ""));
  const respond = (status, rows) => ({ ok: status < 400, status, text: async () => JSON.stringify(rows) });
  if (options.method === "POST") {
    // created_at 由資料庫 default now() 蓋章（與 tests/duel-api.test.js 相同；獨立跑道靠它鏈式推進）
    const bodies = Array.isArray(body) ? body : [body];
    const rows = bodies.map((b) => Object.assign({ id: uuid(), created_at: new Date().toISOString() }, b));
    rows.forEach((r) => db[table].push(r));
    return respond(201, representation ? rows : []);
  }
  if (options.method === "PATCH") {
    const matched = db[table].filter((r) => filters.every(([k, v]) => String(r[k]) === String(v)));
    matched.forEach((r) => Object.assign(r, body));
    return respond(200, representation ? matched : []);
  }
  if (options.method === "DELETE") {
    const matched = db[table].filter((r) => filters.every(([k, v]) => String(r[k]) === String(v)));
    db[table] = db[table].filter((r) => !filters.every(([k, v]) => String(r[k]) === String(v)));
    return respond(200, representation ? matched : []);
  }
  return respond(200, db[table].filter((r) => filters.every(([k, v]) => String(r[k]) === String(v))));
}

/* 以 fake sb 載入真正的 /api/duel、/api/bank 與 /api/admin */
const adminUtil = require("../lib/admin-util");
adminUtil.sb = fakeSb;
const duelHandler = require("../api/duel.js");
const adminHandler = require("../api/admin.js");
const bankHandler = require("../api/bank.js");

const ROOT = path.join(__dirname, "..");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".json": "application/json",
  ".svg": "image/svg+xml"
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost");
  try {
    if (u.pathname === "/api/bank") {
      req.url = u.pathname + u.search;
      return bankHandler(req, res);
    }
    if (u.pathname === "/api/duel") {
      let body = {};
      if (req.method === "POST") {
        body = await new Promise((resolve) => {
          let d = "";
          req.on("data", (c) => (d += c));
          req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { resolve({}); } });
        });
        req.body = body;
      }
      req.url = u.pathname + u.search;
      return duelHandler(req, res);
    }
    if (u.pathname === "/api/admin") {
      if (req.method === "POST") {
        req.body = await new Promise((resolve) => {
          let d = "";
          req.on("data", (c) => (d += c));
          req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { resolve({}); } });
        });
      }
      req.url = u.pathname + u.search;
      return adminHandler(req, res);
    }
    // 靜態檔
    let fp = path.join(ROOT, decodeURIComponent(u.pathname));
    if (fp.endsWith("/") || !path.extname(fp)) fp = path.join(fp, "index.html");
    if (!fp.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    fs.readFile(fp, (err, data) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream" });
      res.end(data);
    });
  } catch (e) {
    res.writeHead(500);
    res.end(JSON.stringify({ error: String((e && e.message) || e) }));
  }
});

const port = Number(process.argv[2]) || 8791;
server.listen(port, () => console.log("duel test server on http://localhost:" + port));
