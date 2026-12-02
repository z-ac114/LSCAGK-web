// build-bank.js — 題庫重建腳本
// 用法：node scripts/build-bank.js <quiz-database.js> <quiz-distractors.json> [輸出路徑]
//   資料來源（Quiz Helper 匯出）：
//     1. 題庫檔（JS）：    "題目文字": "正確答案"（多選以；分隔；可能答案以｜分隔）
//     2. 選項庫（JSON）：  { "題目文字": { "options": [...], "answer": "..." } }
//   產出：competition/guoqing.js 同格式（每行 {"q":...,"options":[...],"c":N}）
//         —— /api/bank 以此為種子，競賽模擬／多人對戰／管理後台全部經它取得題庫。
// 規則：答案以題庫檔為準（找不到選項時退回選項庫的 answer）；｜候選逐一比對選項；
//       多選（；）標記 multi（練習賽略過）；fold 去重（那/哪、什麼/甚麼、標點全半形）。
"use strict";
const fs = require("fs");
const path = require("path");

const [, , dbArg, disArg, outArg] = process.argv;
if (!dbArg || !disArg) {
  console.error("用法：node scripts/build-bank.js <quiz-database.js> <quiz-distractors.json> [輸出] [fixes]");
  process.exit(1);
}
const OUT = outArg || path.join(__dirname, "..", "competition", "guoqing.js");
const FIXES_PATH = path.join(__dirname, "..", "competition", "bank-fixes.json");

/* 與前後端正規化一致 */
function norm(s) {
  return String(s == null ? "" : s)
    .replace(/\uFEFF/g, "")
    .replace(/\u3000/g, " ")
    .replace(/（/g, "(").replace(/）/g, ")")
    .replace(/，/g, ",").replace(/；/g, ";").replace(/：/g, ":")
    .replace(/？/g, "?").replace(/！/g, "!")
    .replace(/[「」『』“”‘’]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}
function fold(s) {
  return String(s || "").normalize("NFKC").toLowerCase()
    .replace(/那/g, "哪").replace(/什麼/g, "甚麼")
    .replace(/哪一個/g, "哪個").replace(/哪一項/g, "哪項")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/* 1. 題庫檔（支援 const quizDatabase = { … } 或行式） */
function parseDatabase(src) {
  const qa = {};
  for (const line of src.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("//") || t === "{" || t === "}" || t === "};") continue;
    const m = t.match(/^"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/);
    if (!m) continue;
    qa[JSON.parse('"' + m[1] + '"')] = JSON.parse('"' + m[2] + '"');
  }
  return qa;
}

/* 2. 選項庫 */
function parseDistractors(src) {
  const obj = JSON.parse(src);
  return obj && typeof obj === "object" ? obj : {};
}

/* 3. 組題 */
function build(qa, distractors) {
  const items = [];
  let multi = 0, noOptions = 0, noMatch = 0;
  const seen = new Map(); // fold → q
  let dupes = 0;
  for (const q of Object.keys(qa)) {
    const rawAnswer = String(qa[q] == null ? "" : qa[q]).trim();
    if (!q.trim() || !rawAnswer) continue;
    const d = distractors[q];
    let options = d && Array.isArray(d.options) ? d.options.map((o) => String(o == null ? "" : o).trim()) : null;
    if (!options || options.length < 2) { noOptions++; continue; }
    // 清理選項文字：Quiz Helper 匯出偶見「答案|殘片」（如「重量|上都」）——僅保留首段
    options = options.map((o) => o.split("|")[0].trim()).filter(Boolean);
    // 選項去重（保持順序）
    options = options.filter((o, i) => options.indexOf(o) === i);
    if (options.length < 2) { noOptions++; continue; }

    // 答案候選：｜與 | 分隔皆為可能答案；；為多選「或」複合答案（如填空題「陳獨秀；上海」為單一選項）
    const isMultiRaw = rawAnswer.indexOf("；") >= 0;
    let candidates = rawAnswer.split(/[｜|]/).map((s) => s.replace(/（?比賽官方答案不正確）?|（?官方答案不確定）?/g, "").trim()).filter(Boolean);
    if (!candidates.length && d && d.answer) candidates = [String(d.answer).trim()];

    // 1) 完整候選比對（含；的複合答案視為單一選項文字）
    let c = -1;
    for (const cand of candidates) {
      if (!cand) continue;
      const idx = options.findIndex((o) => norm(o) === norm(cand));
      if (idx >= 0) { c = idx; break; }
    }
    if (c < 0 && d && d.answer) {
      const idx = options.findIndex((o) => norm(o) === norm(String(d.answer).trim()));
      if (idx >= 0) c = idx;
    }
    if (c >= 0) { push({ q, options, c }); continue; }

    // 2) 多選：；分隔且各部分分別對應到選項（練習賽略過 multi）
    if (isMultiRaw) {
      const parts = rawAnswer.split("；").map((s) => s.trim()).filter(Boolean);
      const idxs = parts.map((p) => options.findIndex((o) => norm(o) === norm(p)));
      if (parts.length && idxs.every((i) => i >= 0)) {
        multi++;
        push({ q, options, c: idxs[0], multi: true });
        continue;
      }
    }
    noMatch++;
  }
  function push(item) {
    const k = fold(item.q);
    if (!k) return;
    if (seen.has(k)) { dupes++; return; } // 去重：同義題只留一題（先到先得）
    seen.set(k, item.q);
    items.push(item);
  }
  return { items, multi, noOptions, noMatch, dupes };
}

/* 4. 套用人工審查修訂（bank-fixes.json）：
      setAnswer（於選項中定位 → c）、optionFix（選項文字替換）、reword（改題目）、
      setOptions（整組替換）；每題附 fix 欄位＝修訂原因（管理後台顯示「已修訂」）。 */
function applyFixes(items, fixes) {
  const byFold = new Map(items.map((it) => [fold(it.q), it]));
  let applied = 0;
  const misses = [];
  for (const f of fixes) {
    const it = byFold.get(fold(f.q));
    if (!it) { misses.push({ q: f.q, error: "題庫中找不到" }); continue; }
    if (Array.isArray(f.setOptions)) {
      const opts = f.setOptions.map((o) => String(o).trim()).filter(Boolean);
      if (opts.length < 2) { misses.push({ q: f.q, error: "setOptions 無效" }); continue; }
      it.options = opts;
    }
    if (f.optionFix && f.optionFix.from != null && f.optionFix.to != null) {
      const i = it.options.findIndex((o) => norm(o) === norm(f.optionFix.from));
      if (i < 0) { misses.push({ q: f.q, error: "optionFix 找不到選項「" + f.optionFix.from + "」" }); continue; }
      it.options[i] = String(f.optionFix.to).trim();
    }
    if (f.reword && f.reword.trim()) it.q = f.reword.trim();
    if (f.setAnswer != null) {
      const i = it.options.findIndex((o) => norm(o) === norm(f.setAnswer));
      if (i < 0) { misses.push({ q: f.q, error: "setAnswer「" + f.setAnswer + "」不在選項中" }); continue; }
      it.c = i;
    }
    if (it.c >= it.options.length) { misses.push({ q: f.q, error: "c 越界" }); continue; }
    it.fix = String(f.reason || "").trim();
    applied++;
  }
  return { applied, misses };
}

/* ---- main ---- */
const qa = parseDatabase(fs.readFileSync(dbArg, "utf8"));
const distractors = parseDistractors(fs.readFileSync(disArg, "utf8"));
const { items, multi, noOptions, noMatch, dupes } = build(qa, distractors);

let fixResult = null;
let fixCount = 0;
if (fs.existsSync(FIXES_PATH)) {
  const fixes = JSON.parse(fs.readFileSync(FIXES_PATH, "utf8"));
  fixResult = applyFixes(items, fixes);
  fixCount = fixResult.applied;
}

const header =
  "// 全民國情知識大賽題庫 (guoqing.js)\n" +
  "// 由 scripts/build-bank.js 產生——請勿直接手改；改用 Quiz Helper 匯出的題庫檔＋選項庫重跑：\n" +
  "//   node scripts/build-bank.js <quiz-database.js> <quiz-distractors.json>\n" +
  "//   （bank-fixes.json 的人工審查修訂會自動套用）\n" +
  "// 每題: q = 題目文字, options = 選項陣列, c = 正確答案索引（0 起）；multi = 多選題（練習賽略過）\n" +
  "//       fix = 人工審查修訂說明（該題曾經修改及原因）\n" +
  "// 來源：quiz-database（答案鍵）＋ quiz-distractors（選項）＋ bank-fixes（審查修訂）；已去重\n" +
  "const GQ_QUESTION_BANK = [\n" +
  items.map((it) => "  " + JSON.stringify({ q: it.q, options: it.options, c: it.c, ...(it.multi ? { multi: true } : {}), ...(it.fix ? { fix: it.fix } : {}) }) + ",").join("\n") +
  "\n];\n";

fs.writeFileSync(OUT, header, "utf8");
console.log("✔ 已寫出 " + OUT);
console.log("  題庫檔題數: " + Object.keys(qa).length + " | 選項庫題數: " + Object.keys(distractors).length);
console.log("  產出題數: " + items.length + "（多選 " + multi + "）");
console.log("  略過：無選項 " + noOptions + " ／ 答案無法對應選項 " + noMatch + " ／ 重複 " + dupes);
if (fixResult) {
  console.log("  審查修訂：套用 " + fixCount + " 筆");
  fixResult.misses.forEach((m) => console.log("  ✗ 未套用：「" + m.q.slice(0, 30) + "」— " + m.error));
}
