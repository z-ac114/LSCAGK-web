#!/bin/bash
# make-years-pdf.sh — 從 quiz-helper 的 quiz-database.js（~3231 題）抽出「答案為明確年份」的題目，
# 交由 quiz-helper/main 的 make-study-pdf.sh 以 v39 版式製作 PDF（分類、覆寫、頁碼機制全沿用）。
# 用法: bash scripts/make-years-pdf.sh [quiz-helper/main 路徑]
# 產出: study/years.pdf、study/years.json、study/years.bank.js
set -e
QH_DIR="${1:-/Users/zac114/Documents/quiz-helper/main}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/study"
mkdir -p "$OUT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ---- 抽取：答案（經 PDF overrides/google 修正後）為明確年份的題目 ----
node -e '
const fs = require("fs"), vm = require("vm");
const qhDir = process.argv[1], tmp = process.argv[2], outDir = process.argv[3];
const src = fs.readFileSync(qhDir + "/quiz-database.js", "utf8");
const env = {}; env.globalThis = env; env.window = env; vm.createContext(env);
vm.runInContext(src, env);
const db = vm.runInContext("quizDatabase", env);
const entries = Object.entries(db);

/* 分類解析（與 make-study-pdf.sh 的 python 相同規則） */
const catRe = /^\s*\/\/\s*=+\s*(.+?)\s*=+\s*$/;
const entryRe = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")\s*,?\s*$/;
const cats = []; let cur = "未分類";
for (const line of src.split("\n")) {
  const m = catRe.exec(line);
  if (m) { cur = m[1].trim(); continue; }
  if (entryRe.exec(line)) cats.push(cur);
}
if (cats.length !== entries.length) throw new Error("分類解析數量不符: " + cats.length + " vs " + entries.length);

/* 覆寫規則自 make-study-pdf.sh 抽取 —— 篩選基準與 PDF 實際顯示的答案一致 */
const sh = fs.readFileSync(qhDir + "/make-study-pdf.sh", "utf8");
function heredoc(name) {
  const re = new RegExp(name + "=\\$\\(cat <<.(\\w+).([\\s\\S]*?)\\n\\1\\)");
  const m = re.exec(sh);
  return m ? m[2] : "";
}
const OVR = heredoc("DEFAULT_OVERRIDES").split("\n").filter((l) => l.trim())
  .map((l) => { const f = l.trim().split("|"); while (f.length < 4) f.push(""); return f; });
const GOO = heredoc("DEFAULT_GOOGLE").split("\n").filter((l) => l.trim())
  .map((l) => { const f = l.trim().split("|"); return [f[0], f[1] || ""]; });

function effective(q, a) {
  for (const [sub, oans, , oq] of OVR) {
    if (sub && q.includes(sub)) { if (oq) q = oq; if (oans) a = oans; }
  }
  let main = (a.split(/[｜|]/)[0] || "").trim();
  if (/官方答案不確定|答案可能有誤/.test(a)) {
    const g = GOO.find(([sub]) => sub && q.includes(sub));
    if (g) main = g[1];
  }
  return { q, main };
}

/* 答案須「明確為年份」：以西元／公元年份開頭（可帶年月日；裸年份亦算） */
const YEAR_RE = /^(?:西元|公元)?\s*(1[5-9]\d{2}|20\d{2})\s*(?:年|$|年?\s*\d{1,2}\s*月)/;

const sections = [];
const seen = new Set();
for (let i = 0; i < entries.length; i++) {
  const [q, a] = entries[i];
  const eff = effective(q, a);
  if (!YEAR_RE.test(eff.main)) continue;
  if (seen.has(q)) continue;
  seen.add(q);
  const cat = cats[i];
  let sec = sections.find((s) => s.cat === cat);
  if (!sec) { sec = { cat, items: [] }; sections.push(sec); }
  sec.items.push([q, a]);
}
if (!sections.length) throw new Error("沒有符合的題目");

let js = "// 年份題 subset — 由 make-years-pdf.sh 自 quiz-database.js 抽出（答案為明確年份）\nvar quizDatabase = {\n";
for (const sec of sections) {
  js += "// ===== " + sec.cat + " =====\n";
  for (const [q, a] of sec.items) js += JSON.stringify(q) + ": " + JSON.stringify(a) + ",\n";
}
js += "};\n";
fs.writeFileSync(tmp + "/quiz-database.js", js);
fs.writeFileSync(outDir + "/years.json", JSON.stringify({
  generated: new Date().toISOString(),
  count: sections.reduce((n, s) => n + s.items.length, 0),
  sections: sections.map((s) => ({ category: s.cat, questions: s.items.map(([q, a]) => ({ q, a })) })),
}, null, 1));
console.log("subset:", sections.reduce((n, s) => n + s.items.length, 0), "題 /", sections.length, "分類");
' "$QH_DIR" "$TMP" "$OUT"

# ---- 交由 quiz-helper 的 make-study-pdf.sh 製作（v39 版式） ----
# 本冊改版：青色配色 + 標題「年份題庫」（只改 TMP 內的副本，原腳本不動）
cp "$QH_DIR/make-study-pdf.sh" "$TMP/"
perl -CSD -Mutf8 -pi -e '
  s/TITLE_BASE="第五屆「全民國情」參考資料"/TITLE_BASE="年份題庫"/;   # 檔名：年份題庫-v1.pdf
  # 封面右側直排標題保留「第五屆「全民國情」知識大賽」（比賽名稱）
  s/<span>參<\/span><span>考<\/span><span>資<\/span><span>料<\/span>/<span>年<\/span><span>份<\/span><span>題<\/span><span>庫<\/span>/;
  s/#542884/#0e7490/g;   # 深紫 → 深青
  s/#6a4fa3/#0891b2/g;   # 中紫 → 青
  s/#d6cde9/#a5f3fc/g;   # 淡紫 → 淡青
  s/#f2eff6/#ecfeff/g;   # 封面底 → 青白
  s/#c4b8dd/#67e8f9/g;   # 點線 → 青
  s/hue-rotate\(215deg\)/hue-rotate(140deg)/;   # 浮水印校徽 icon：紫 → 青
  s/\.cv-top img \{\{ width: 26px; height: 26px; border-radius: 50%; \}\}/.cv-top img {{ width: 26px; height: 26px; border-radius: 50%; filter: sepia(1) saturate(3) hue-rotate(140deg) brightness(1.05); }}/   # 頂部小 logo 一併染青（f-string 雙花括號）
' "$TMP/make-study-pdf.sh"
cp "$QH_DIR/agk-icon.png" "$QH_DIR/NotoSansTC.ttf" "$QH_DIR/LXGWWenKaiMonoTC-Regular.ttf" "$QH_DIR/LXGWWenKaiMonoTC-Medium.ttf" "$TMP/"
(cd "$TMP" && bash make-study-pdf.sh)
cp "$TMP/年份題庫-v1.pdf" "$OUT/years.pdf"
rm -f "$OUT/years.html"

# ---- years.bank.js（同 subset 資料） ----
node -e '
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(process.argv[1] + "/years.json", "utf8"));
const lines = [];
for (const s of j.sections) for (const it of s.questions) lines.push("  " + JSON.stringify({ q: it.q, a: it.a, cat: s.category }));
fs.writeFileSync(process.argv[1] + "/years.bank.js", "// 年份學習題庫 (years.bank.js) — 答案為年份之題目（無選項）\n// 來源：quiz-database.js（共 " + j.count + " 題）\nvar YEARS_QUESTION_BANK = [\n" + lines.join(",\n") + "\n];\n");
console.log("years.bank.js:", j.count, "題");
' "$OUT"
echo "PDF → $OUT/years.pdf"
