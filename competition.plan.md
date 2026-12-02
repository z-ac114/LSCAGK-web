# competition.plan.md — 競賽模擬（單人模式）備忘

## 待修（2026-12-02 回報，未重現／未診斷）
- 單人模式的第一題「總是壞的」（user 原話：the first question is always bugged）。
  症狀未具體描述——待重現：可能是首題渲染／計時起跑／題庫載入時序問題。
  線索：頁面載入時 /api/admin?op=bank-override 可能失敗或慢（本地測試見過 500），
  題庫（guoqing.js＋雲端覆寫層）未就緒時首題行為需檢查。
- 狀態：待辦（user 要求稍後處理）。
