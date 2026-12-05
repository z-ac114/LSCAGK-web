// /api/admin — 管理後台 API（單一函數，依 ?op= 分派；Hobby 方案 12 函數上限內）
//   POST ?op=verify          — 驗證管理員帳密（5 次／分鐘／IP）
//   GET  ?op=pdfs            — 列出已上傳 PDF
//   POST ?op=sign            — 取得 Storage 簽名上傳 URL
//   POST ?op=finalize        — 上傳完成後寫入 pdfs 資料表
//   PATCH ?op=pdfs           — 更新標題／描述／分類
//   DELETE ?op=pdfs {id}     — 刪除 PDF（含儲存空間檔案）
//   GET  ?op=leaderboard     — 列出成績（最新 1000 筆）
//   DELETE ?op=leaderboard {ids} — 刪除指定成績
"use strict";
const fs = require("fs");
const path = require("path");
const { SB_URL, authConfigured, checkAuth, readBody, json, envError, serviceHeaders, sb, UUID_RE, safePath } = require("../lib/admin-util");
const { rateLimit } = require("../lib/game-util");

const MAX_SIZE = 50 * 1024 * 1024; // 50MB

/* ---------- verify ---------- */
async function handleVerify(req, res) {
  if (!authConfigured()) {
    json(res, 500, { error: "伺服器未設定 ADMIN_USERNAME／ADMIN_PASSWORD 環境變數，請於 Vercel 專案設定後重新部署。" });
    return;
  }
  if (!rateLimit(req, 5, 60000)) { json(res, 429, { error: "嘗試次數過多，請一分鐘後再試。" }); return; }
  if (!checkAuth(req)) { json(res, 401, { error: "帳號或密碼不正確。" }); return; }
  json(res, 200, { ok: true });
}

/* ---------- pdfs: GET / PATCH / DELETE ---------- */
async function handlePdfs(req, res, url) {
  if (req.method === "GET") {
    const signPath = url && url.searchParams.get("sign");
    if (signPath) {
      if (!safePath(signPath)) { json(res, 400, { error: "無效的路徑。" }); return; }
      const sr = await sb("/storage/v1/object/sign/pdfs/" + signPath, {
        method: "POST",
        headers: serviceHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ expiresIn: 600 })
      });
      const stext = await sr.text();
      let sj = {};
      try { sj = JSON.parse(stext); } catch (e) {}
      if (!sr.ok || !sj.signedURL) { json(res, 502, { error: "簽署失敗：" + stext.slice(0, 200) }); return; }
      json(res, 200, { url: SB_URL + "/storage/v1" + sj.signedURL });
      return;
    }
    const r = await sb("/rest/v1/pdfs?select=*&order=created_at.desc", { headers: serviceHeaders() });
    const text = await r.text();
    if (!r.ok) { json(res, 502, { error: "Supabase 讀取失敗：" + text.slice(0, 200) }); return; }
    let rows = [];
    try { rows = JSON.parse(text); } catch (e) { rows = []; }
    json(res, 200, { rows });
    return;
  }

  if (req.method === "PATCH") {
    const body = await readBody(req);
    const id = String(body.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) { json(res, 400, { error: "無效的 id。" }); return; }
    const patch = {};
    if (body.title != null) patch.title = String(body.title).trim().slice(0, 120);
    if (body.description != null) patch.description = String(body.description).slice(0, 500);
    if (body.tag != null) patch.tag = String(body.tag).trim().slice(0, 30);
    if (body.extra != null) patch.extra = !!body.extra;
    if (body.pages != null) patch.pages = String(body.pages).slice(0, 30);
    if (!Object.keys(patch).length) { json(res, 400, { error: "沒有要更新的欄位。" }); return; }
    const doPatch = (payload) =>
      sb("/rest/v1/pdfs?id=eq." + encodeURIComponent(id), {
        method: "PATCH",
        headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
        body: JSON.stringify(payload)
      }).then((rr) => rr.text().then((t) => ({ ok: rr.ok, text: t })));
    let upd = await doPatch(patch);
    // 資料表尚未加 pages 欄時：退回不含頁數的更新
    if (!upd.ok && patch.pages && /pages/i.test(upd.text)) {
      delete patch.pages;
      upd = await doPatch(patch);
    }
    if (!upd.ok) { json(res, 502, { error: "更新失敗：" + upd.text.slice(0, 200) }); return; }
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "DELETE") {
    const body = await readBody(req);
    const id = String(body.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) { json(res, 400, { error: "無效的 id。" }); return; }
    // 先取得 storage_path
    const q = await sb("/rest/v1/pdfs?select=storage_path&id=eq." + encodeURIComponent(id), { headers: serviceHeaders() });
    const qtext = await q.text();
    let rows = [];
    try { rows = JSON.parse(qtext); } catch (e) {}
    const path = rows && rows[0] && rows[0].storage_path;
    if (path && safePath(path)) {
      await sb("/storage/v1/object/pdfs/" + path, { method: "DELETE", headers: serviceHeaders() });
    }
    const r = await sb("/rest/v1/pdfs?id=eq." + encodeURIComponent(id), {
      method: "DELETE",
      headers: serviceHeaders({ Prefer: "return=representation" })
    });
    if (!r.ok) {
      const text = await r.text();
      json(res, 502, { error: "刪除失敗：" + text.slice(0, 200) });
      return;
    }
    json(res, 200, { ok: true });
    return;
  }

  json(res, 405, { error: "Method not allowed" });
}

/* ---------- pdfs: sign ---------- */
async function handleSign(req, res) {
  if (req.method !== "POST") { json(res, 405, { error: "Method not allowed" }); return; }
  const body = await readBody(req);
  const size = Number(body.size) || 0;
  const filename = String(body.filename || "file.pdf");
  if (!/\.pdf$/i.test(filename)) { json(res, 400, { error: "只接受 PDF 檔案。" }); return; }
  if (size <= 0 || size > MAX_SIZE) { json(res, 400, { error: "檔案大小須為 0–50MB。" }); return; }
  const path = "uploads/" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".pdf";
  const r = await sb("/storage/v1/object/upload/sign/pdfs/" + path, {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ expiresIn: 3600 })
  });
  const text = await r.text();
  let j = {};
  try { j = JSON.parse(text); } catch (e) {}
  if (!r.ok || !j.url) { json(res, 502, { error: "取得上傳位址失敗：" + text.slice(0, 200) }); return; }
  // j.url 形如 /object/upload/sign/{bucket}/{path}?token=...，需加 /storage/v1 前綴
  json(res, 200, { path, uploadUrl: SB_URL + "/storage/v1" + j.url });
}

/* ---------- pdfs: finalize ---------- */
async function handleFinalize(req, res) {
  if (req.method !== "POST") { json(res, 405, { error: "Method not allowed" }); return; }
  const body = await readBody(req);
  const path = String(body.path || "");
  const title = String(body.title || "").trim();
  if (!safePath(path) || !title) { json(res, 400, { error: "參數不完整。" }); return; }
  // 確認檔案真的已上傳（使用 authenticated 端點，兼容私密／公開 bucket）
  const head = await sb("/storage/v1/object/authenticated/pdfs/" + path, { method: "HEAD", headers: serviceHeaders() });
  if (!head.ok) { json(res, 400, { error: "找不到已上傳的檔案，請重新上傳。" }); return; }
  const row = {
    title: title.slice(0, 120),
    description: String(body.description || "").slice(0, 500),
    tag: String(body.tag || "競賽資料").slice(0, 30),
    extra: !!body.extra,
    storage_path: path,
    file_size: Number(body.size) || null,
    filename: String(body.filename || "").slice(0, 200)
  };
  if (body.pages) row.pages = String(body.pages).slice(0, 30);
  const doInsert = (payload) =>
    sb("/rest/v1/pdfs", {
      method: "POST",
      headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "return=representation" }),
      body: JSON.stringify(payload)
    }).then((rr) => rr.text().then((t) => ({ ok: rr.ok, text: t })));
  let ins = await doInsert(row);
  // 資料表尚未加 pages 欄時：退回不含頁數的寫入
  if (!ins.ok && row.pages && /pages/i.test(ins.text)) {
    delete row.pages;
    ins = await doInsert(row);
  }
  if (!ins.ok) { json(res, 502, { error: "寫入資料庫失敗：" + ins.text.slice(0, 200) }); return; }
  let inserted = [];
  try { inserted = JSON.parse(ins.text); } catch (e) {}
  json(res, 200, { row: inserted[0] || row });
}

/* ---------- leaderboard: GET / DELETE ---------- */
async function handleLeaderboard(req, res) {
  if (req.method === "GET") {
    const r = await sb("/rest/v1/leaderboard?select=id,name,score,total,accuracy,time_taken,mode,created_at,exam_style&order=created_at.desc&limit=1000", {
      headers: serviceHeaders()
    });
    const text = await r.text();
    if (!r.ok) { json(res, 502, { error: "Supabase 讀取失敗：" + text.slice(0, 200) }); return; }
    let rows = [];
    try { rows = JSON.parse(text); } catch (e) { rows = []; }
    json(res, 200, { rows });
    return;
  }

  if (req.method === "DELETE") {
    const body = await readBody(req);
    // leaderboard.id 是整數主鍵（非 UUID）——只接受純數字字串，避免 parseInt 寬鬆解析
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.map((i) => (/^\d{1,15}$/.test(String(i)) ? parseInt(i, 10) : 0)).filter((n) => n > 0))]
      : [];
    if (!ids.length) { json(res, 400, { error: "沒有有效的記錄 id。" }); return; }
    // 只編碼 id 值；若把整段 id=in.(...) 編碼，PostgREST 會收到一個未知參數而非 id 篩選器
    const list = ids.map((i) => encodeURIComponent(String(i))).join(",");
    const r = await sb("/rest/v1/leaderboard?id=in.(" + list + ")", {
      method: "DELETE",
      headers: serviceHeaders({ Prefer: "return=representation" })
    });
    const text = await r.text();
    if (!r.ok) { json(res, 502, { error: "Supabase 刪除失敗：" + text.slice(0, 200) }); return; }
    let deleted = [];
    try { deleted = JSON.parse(text); } catch (e) { deleted = []; }
    json(res, 200, { deleted: deleted.length });
    return;
  }

  json(res, 405, { error: "Method not allowed" });
}

/* ---------- bank-override：題庫雲端覆寫層 ----------
   GET（公開）— 讀取覆寫層（競賽頁／管理後台套用）
   POST（管理員）— upsert 覆寫項 { entries: [{ q, origQ?, options, c, deleted? }] } */
async function handleBankOverrideGet(res) {
  const r = await sb("/rest/v1/question_overrides?select=*&bank=eq.guoqing&order=updated_at.desc&limit=3000", { headers: serviceHeaders() });
  const text = await r.text();
  if (!r.ok) { json(res, 502, { error: "讀取失敗：" + text.slice(0, 150) }); return; }
  let rows = [];
  try { rows = JSON.parse(text); } catch (e) { rows = []; }
  json(res, 200, { rows });
}

async function handleBankOverridePost(req, res) {
  const body = await readBody(req);
  const entries = Array.isArray(body.entries) ? body.entries : [];
  if (!entries.length) { json(res, 400, { error: "沒有要儲存的項目。" }); return; }
  const rows = [];
  const staleQ = [];  // 改題時須刪除的舊題文字行
  for (const e of entries) {
    const q = String(e.q || "").trim();
    if (!q || !Array.isArray(e.options) || e.options.length < 2) continue;
    const origQ = String(e.origQ || "").trim();
    if (origQ && origQ !== q) staleQ.push(origQ);
    rows.push({
      bank: "guoqing", q,
      // orig_q = 基底題庫的原始題文字（未改題前）。讀取方以它對回基底題目作覆寫／刪除；
      // 缺了它，改題文字後的覆寫無法對回原題，會在題庫出現新舊兩條。
      orig_q: origQ || q,
      options: e.options.map((o) => String(o == null ? "" : o)),
      c: Number.isInteger(e.c) && e.c >= 0 && e.c < e.options.length ? e.c : 0,
      deleted: !!e.deleted
    });
  }
  if (!rows.length) { json(res, 400, { error: "沒有有效的項目。" }); return; }
  // 題目文字曾被修改：先刪走以舊文字（q 或 orig_q）儲存的行（避免新舊兩版同時存在）
  if (staleQ.length) {
    const list = staleQ.map((q) => "\"" + q.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + "\"").join(",");
    const filter = "or=" + encodeURIComponent("(q.in.(" + list + "),orig_q.in.(" + list + "))");
    await sb("/rest/v1/question_overrides?bank=eq.guoqing&" + filter, {
      method: "DELETE", headers: serviceHeaders()
    });
  }
  const upsertBody = JSON.stringify(rows);
  let r = await sb("/rest/v1/question_overrides?on_conflict=bank,q", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" }),
    body: upsertBody
  });
  // 資料表尚未加 orig_q 欄時：退回不含 orig_q 的寫入（行為同舊版）
  if (!r.ok && /orig_q/i.test(await r.clone().text())) {
    const legacy = rows.map(({ orig_q, ...rest }) => rest);
    r = await sb("/rest/v1/question_overrides?on_conflict=bank,q", {
      method: "POST",
      headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" }),
      body: JSON.stringify(legacy)
    });
  }
  if (!r.ok) {
    const t = await r.text();
    json(res, 502, { error: "儲存失敗：" + t.slice(0, 150) });
    return;
  }
  json(res, 200, { ok: true, saved: rows.length });
}

/* ---------- question-report：題目錯誤回報（單人模式玩家提交） ----------
   儲存於 question_overrides 表，bank="guoqing_report"（與題庫覆寫層 bank=guoqing 分隔，
   不會影響線上題庫）。同一題保留最新一則（on_conflict=bank,q）。
   編碼：q = 題目文字（鍵）、orig_q = 回報的正確答案、options = [原因, 來源]、c = 0 */
async function handleQuestionReportPost(req, res) {
  if (!rateLimit(req, 5, 60000)) { json(res, 429, { error: "回報次數過多，請稍後再試。" }); return; }
  const body = await readBody(req);
  const q = String(body.q || "").trim().slice(0, 400);
  const correctAnswer = String(body.correctAnswer || "").trim().slice(0, 200);
  const reason = String(body.reason || "").trim().slice(0, 1000);
  const source = String(body.source || "").trim().slice(0, 300);
  if (!q) { json(res, 400, { error: "缺少題目。" }); return; }
  if (!correctAnswer) { json(res, 400, { error: "請填寫正確答案。" }); return; }
  if (!reason) { json(res, 400, { error: "請說明原因。" }); return; }
  if (!source) { json(res, 400, { error: "請提供來源作為證據。" }); return; }
  const row = {
    bank: "guoqing_report", q,
    orig_q: correctAnswer,
    options: [reason, source],
    c: 0, deleted: false
  };
  const r = await sb("/rest/v1/question_overrides?on_conflict=bank,q", {
    method: "POST",
    headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" }),
    body: JSON.stringify(row)
  });
  if (!r.ok) {
    const t = await r.text();
    json(res, 502, { error: "儲存失敗：" + t.slice(0, 150) });
    return;
  }
  json(res, 200, { ok: true });
}

async function handleQuestionReports(res) {
  const r = await sb("/rest/v1/question_overrides?select=*&bank=eq.guoqing_report&order=updated_at.desc&limit=200", { headers: serviceHeaders() });
  const text = await r.text();
  if (!r.ok) { json(res, 502, { error: "讀取失敗：" + text.slice(0, 150) }); return; }
  let rows = [];
  try { rows = JSON.parse(text); } catch (e) { rows = []; }
  json(res, 200, { rows });
}

async function handleQuestionReportDelete(req, res) {
  const body = await readBody(req);
  const q = String(body.q || "").slice(0, 400);
  if (!q) { json(res, 400, { error: "缺少題目。" }); return; }
  const r = await sb("/rest/v1/question_overrides?bank=eq.guoqing_report&q=" + encodeURIComponent(q), {
    method: "DELETE", headers: serviceHeaders({ Prefer: "return=representation" })
  });
  if (!r.ok) { json(res, 502, { error: "刪除失敗：" + (await r.text()).slice(0, 150) }); return; }
  let deleted = [];
  try { deleted = JSON.parse(await r.text()); } catch (e) {}
  json(res, 200, { deleted: deleted.length });
}

/* ---------- override-cleanup：清除舊題庫覆寫（保留指定時點之後者） ----------
   POST { cutoff?: ISO } — 預設保留 2026-12-02 12:00（HKT）之後的記錄；
   僅作用於 bank=guoqing（題庫覆寫層），guoqing_report（題目回報）不受影響。 */
async function handleOverrideCleanup(req, res) {
  const body = await readBody(req);
  const cutoff = String(body.cutoff || "2026-12-02T04:00:00.000Z"); // 12:00 HKT = 04:00 UTC
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(cutoff)) { json(res, 400, { error: "cutoff 必須是 ISO 時間。" }); return; }
  // 題庫覆寫（bank=guoqing）：只刪 cutoff 之前的；審查佇列（bank=guoqing_triage）：已棄用，全數清除
  const r = await sb("/rest/v1/question_overrides?bank=eq.guoqing&updated_at=lt." + encodeURIComponent(cutoff), {
    method: "DELETE", headers: serviceHeaders({ Prefer: "return=representation" })
  });
  if (!r.ok) { json(res, 502, { error: "刪除失敗：" + (await r.text()).slice(0, 150) }); return; }
  let deleted = [];
  try { deleted = JSON.parse(await r.text()); } catch (e) {}
  const rt = await sb("/rest/v1/question_overrides?bank=eq.guoqing_triage", {
    method: "DELETE", headers: serviceHeaders({ Prefer: "return=representation" })
  });
  let triaged = 0;
  if (rt.ok) { try { triaged = JSON.parse(await rt.text()).length; } catch (e) {} }
  json(res, 200, { deleted: Array.isArray(deleted) ? deleted.length : 0, triagePurged: triaged });
}

/* ---------- duel-delete：刪除對戰記錄（連玩家與答案） ----------
   POST { pin } — 逐一刪除 answers → players → games（即使 FK 未設 cascade 也安全） */
async function handleDuelDelete(req, res) {
  const body = await readBody(req);
  const pin = String(body.pin || "").replace(/\D/g, "").slice(0, 6);
  if (!pin) { json(res, 400, { error: "缺少對戰碼。" }); return; }
  const gr = await sb("/rest/v1/games?select=id&pin=eq." + encodeURIComponent(pin) + "&limit=1", { headers: serviceHeaders() });
  const gt = await gr.text();
  if (!gr.ok) { json(res, 502, { error: "讀取失敗：" + gt.slice(0, 150) }); return; }
  let games = [];
  try { games = JSON.parse(gt); } catch (e) {}
  if (!games.length) { json(res, 404, { error: "找不到此對戰。" }); return; }
  const gameId = games[0].id;
  const del = (table) => sb("/rest/v1/" + table + "?game_id=eq." + encodeURIComponent(String(gameId)), {
    method: "DELETE", headers: serviceHeaders()
  });
  const [ra, rp] = await Promise.all([del("answers"), del("players")]);
  if (!ra.ok || !rp.ok) { json(res, 502, { error: "刪除作答／玩家失敗。" }); return; }
  const rg = await sb("/rest/v1/games?id=eq." + encodeURIComponent(String(gameId)), {
    method: "DELETE", headers: serviceHeaders({ Prefer: "return=representation" })
  });
  if (!rg.ok) { json(res, 502, { error: "刪除對戰失敗：" + (await rg.text()).slice(0, 150) }); return; }
  let deleted = [];
  try { deleted = JSON.parse(await rg.text()); } catch (e) {}
  json(res, 200, { deleted: deleted.length });
}

/* ---------- duel-games：多人對戰記錄（管理員） ----------
   GET ?op=duel-games — 最近 100 場對戰＋各場玩家成績
   GET ?op=duel-report&pin=XXXXXX — 單場詳情（玩家總分＋逐題作答） */
async function handleDuelGames(res) {
  const gr = await sb("/rest/v1/games?select=id,pin,status,count,time_limit,created_at&bank=eq.duel&order=created_at.desc&limit=100", { headers: serviceHeaders() });
  const gt = await gr.text();
  if (!gr.ok) { json(res, 502, { error: "讀取失敗：" + gt.slice(0, 150) }); return; }
  let games = [];
  try { games = JSON.parse(gt); } catch (e) {}
  if (!games.length) { json(res, 200, { rows: [] }); return; }
  const ids = games.map((g) => encodeURIComponent(String(g.id))).join(",");
  const pr = await sb("/rest/v1/players?select=game_id,name,score&game_id=in.(" + ids + ")", { headers: serviceHeaders() });
  let players = [];
  if (pr.ok) { try { players = JSON.parse(await pr.text()); } catch (e) {} }
  const byGame = {};
  players.forEach((p) => { (byGame[p.game_id] = byGame[p.game_id] || []).push(p); });
  const rows = games.map((g) => ({
    pin: g.pin,
    status: g.status,
    count: g.count,
    time_limit: g.time_limit,
    created_at: g.created_at,
    players: (byGame[g.id] || []).sort((a, b) => (b.score || 0) - (a.score || 0)).map((p) => ({ name: p.name, score: p.score || 0 }))
  }));
  json(res, 200, { rows });
}

async function handleDuelReport(res, url) {
  const pin = String(url.searchParams.get("pin") || "").replace(/\D/g, "").slice(0, 6);
  if (!pin) { json(res, 400, { error: "缺少對戰碼。" }); return; }
  const gr = await sb("/rest/v1/games?select=id,pin,status,count,time_limit,created_at,questions&bank=eq.duel&pin=eq." + pin + "&limit=1", { headers: serviceHeaders() });
  const gt = await gr.text();
  if (!gr.ok) { json(res, 502, { error: "讀取失敗：" + gt.slice(0, 150) }); return; }
  let games = [];
  try { games = JSON.parse(gt); } catch (e) {}
  const g = games[0];
  if (!g) { json(res, 404, { error: "找不到此對戰。" }); return; }
  const pr = await sb("/rest/v1/players?select=id,name,score&game_id=eq." + encodeURIComponent(String(g.id)) + "&order=score.desc", { headers: serviceHeaders() });
  const ar = await sb("/rest/v1/answers?select=player_id,q_index,option,correct,points&game_id=eq." + encodeURIComponent(String(g.id)) + "&order=q_index.asc", { headers: serviceHeaders() });
  let players = [], answers = [];
  if (pr.ok) { try { players = JSON.parse(await pr.text()); } catch (e) {} }
  if (ar.ok) { try { answers = JSON.parse(await ar.text()); } catch (e) {} }
  const qs = Array.isArray(g.questions) ? g.questions : [];
  const review = [];
  for (let i = 0; i < Math.min(g.count, qs.length); i++) {
    const q = qs[i];
    if (!q) continue;
    review.push({
      q: q.q,
      options: q.options,
      correct: q.c,
      picks: players.map((p) => {
        const a = answers.find((x) => x.player_id === p.id && x.q_index === i);
        return { name: p.name, option: a ? a.option : null, correct: a ? !!a.correct : false, points: a ? a.points || 0 : 0 };
      })
    });
  }
  json(res, 200, {
    pin: g.pin,
    status: g.status,
    count: g.count,
    time_limit: g.time_limit,
    created_at: g.created_at,
    players: players.map((p) => ({ name: p.name, score: p.score || 0 })).sort((a, b) => b.score - a.score),
    review
  });
}

module.exports = async (req, res) => {
  const url = new URL(req.url, "http://x");
  const op = url.searchParams.get("op") || "";
  try {
    if (op === "verify") {
      if (req.method !== "POST") { json(res, 405, { error: "Method not allowed" }); return; }
      await handleVerify(req, res);
      return;
    }

    // 題庫覆寫層：GET 公開（唯讀，供競賽頁套用）
    if (op === "bank-override" && req.method === "GET") {
      if (!process.env.SUPABASE_SERVICE_KEY) { envError(res, "SUPABASE_SERVICE_KEY"); return; }
      if (!rateLimit(req, 120, 60000)) { json(res, 429, { error: "請稍後再試。" }); return; }
      await handleBankOverrideGet(res);
      return;
    }
    if (op === "question-report" && req.method === "POST") { await handleQuestionReportPost(req, res); return; }

    // 其餘操作一律需要管理員權限 + 已設定的服務金鑰
    if (!process.env.SUPABASE_SERVICE_KEY) { envError(res, "SUPABASE_SERVICE_KEY"); return; }
    if (!checkAuth(req)) { json(res, 401, { error: "帳號或密碼不正確。" }); return; }

    /* op=bank-source：回傳基底題庫檔內容（admin 編輯器載入用）。
       原本直接 fetch /competition/guoqing.js，但該路徑已加入遊戲通行證閘門，
       管理員未持遊戲 cookie 時會被導向閘門頁導致解析崩潰；改經管理員 API 取得。 */
    if (op === "bank-source" && req.method === "GET") {
      const candidates = [
        path.join(__dirname, "..", "competition", "guoqing.js"),
        path.join(process.cwd(), "competition", "guoqing.js"),
        path.join(process.cwd(), "guoqing.js"),
        path.join(__dirname, "guoqing.js")
      ];
      for (const f of candidates) {
        try {
          const text = fs.readFileSync(f, "utf8");
          if (text && text.indexOf('"q"') !== -1) { json(res, 200, { text }); return; }
        } catch (e) { /* 嘗試下一個路徑 */ }
      }
      json(res, 404, { error: "找不到題庫檔（competition/guoqing.js）。請確認部署已包含該檔案。" });
      return;
    }

    if (op === "pdfs") { await handlePdfs(req, res, url); return; }
    if (op === "sign") { await handleSign(req, res); return; }
    if (op === "finalize") { await handleFinalize(req, res); return; }
    if (op === "leaderboard") { await handleLeaderboard(req, res); return; }
    if (op === "bank-override") { await handleBankOverridePost(req, res); return; }
    if (op === "override-cleanup" && req.method === "POST") { await handleOverrideCleanup(req, res); return; }
    if (op === "question-reports" && req.method === "GET") { await handleQuestionReports(res); return; }
    if (op === "question-report-delete" && req.method === "POST") { await handleQuestionReportDelete(req, res); return; }
    if (op === "duel-games" && req.method === "GET") { await handleDuelGames(res); return; }
    if (op === "duel-delete" && req.method === "POST") { await handleDuelDelete(req, res); return; }
    if (op === "duel-report" && req.method === "GET") { await handleDuelReport(res, url); return; }

    json(res, 400, { error: "未知的操作。" });
  } catch (err) {
    json(res, 500, { error: "伺服器錯誤：" + String(err && err.message || err) });
  }
};
