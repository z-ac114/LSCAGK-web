# competition.plan.md — 競賽模擬（單人模式）備忘

## 已修（2026-12-02）
- 症狀：點進第一題後題目突然變成另一題。
- 根因：頁面載入時 ensureBank 會非同步抓 /api/admin?op=bank-override，回呼裡的
  refreshLobby() → buildQuestions() 會「重新洗牌並整個替換 QUESTIONS」。若使用者
  在覆寫回應抵達前就點「開始」（冷啟動時回應可達數秒），重建落在遊戲中途，
  同一個 idx 便指向另一題——答題瞬間題目被換走。
- 修復：refreshLobby() 加 `if (started) return;`——開跑後不再重建 QUESTIONS
  （唯一離開遊戲的方式是 location.reload()，守衛安全完整）。
- 驗證：瀏覽器攔截 bank-override 延遲 3 秒模擬慢查詢，搶先開賽後首題文字
  在回呼抵達前後一致（raceFixed=true）。
