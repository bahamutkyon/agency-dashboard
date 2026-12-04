# 額度快滿自動暫停、刷新後自動接續

日期：2026-12-04　狀態：使用者已拍板（照預設）

## 起因

2026-12-03 22:06 撞到 5 小時額度（02:40 刷新）。PM「YouTube 與 B 站音響參考題材帳號」交辦的 4 件外包搜尋
全部記成 failed，失敗報告又立刻餵給 PM（PM 同一份額度，4 次回覆全是額度通知）；刷新後沒有任何機制撿回來。

另外發現既有 bug：CLI **每回合**都會吐 `rate_limit_event`（status=allowed 也吐），
agentManager 卻無條件 `noteRateLimited()` → 每個回合結束都讓背景工作多退避 60 秒。

## 資料來源（實測 CLI 2.1.334）

```json
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1796367000,"rateLimitType":"five_hour",
 "overageStatus":"rejected","isUsingOverage":false,
 "unifiedWindows":{"five_hour":{"utilization":0.03,"resetsAt":1796367000,"status":"allowed"},
                   "seven_day":{"utilization":0.26,"resetsAt":1796536800,"status":"allowed"}}}}
```

status 可能值 allowed / allowed_warning / rejected；resetsAt 是 epoch 秒；utilization 0–1。

## 決策（使用者 2026-12-04 拍板）

1. 使用者在 dashboard 的即時對話**不擋**；只擋背景與自走（排程、學習、workflow、研究、外包、自走迴圈）。
2. 門檻 5 小時視窗 **90%**（env `AGENCY_USAGE_PAUSE_AT` 可調，0–1）。
3. 7 天視窗超過門檻**只推通知、不暫停**（每個 7 天視窗只推一次）；7 天視窗真的 rejected 時才暫停到它刷新。

## 設計

### usageGuard（新模組，純狀態＋計時）
- `observeRateLimit(info)`：每回合由 agentManager 餵入。
  - 5h utilization ≥ 門檻，或 5h／頂層 status = rejected → 暫停到 `five_hour.resetsAt + 2 分鐘`。
  - 7d status = rejected → 暫停到 `seven_day.resetsAt + 2 分鐘`。
  - 7d utilization ≥ 門檻 → 通知一次（以 7d resetsAt 去重）。
  - 只往後延、不縮短；status=allowed 且低於門檻不動作。
- `noteUsageLimitHit()`：從回覆文字偵測到額度通知但沒有可用的 resetsAt 時，保底暫停 30 分鐘。
- `isUsagePaused()`／`usagePauseUntil()`／`whenUsageResumes(cb)`：到期時依序呼叫登記的接續動作。
- 暫停開始、恢復時各推一則 Telegram（`notify`）。
- 重啟還原：`rate_limit_state` 記的是「有效狀態」（任一視窗 rejected 就記 rejected＋該視窗 resetsAt）；server 開機時若是 rejected 且還沒到刷新時間，就還原暫停。不改表結構。

### 背景限流器
- `waitForBackoff` 同時等 usage 暫停 → 排程、學習、workflow、研究、外包「開工前」自動排隊，刷新後自然放行。
- 修 bug：只有 status ≠ allowed 才 `noteRateLimited()`。

### 外包（execute）回合中撞額度
- attachDone 收到結果是額度通知 → 不回報 PM、不記 failed：清掉活動逾時（台帳維持進行中），
  登記 `whenUsageResumes` → 搶背景槽後對同一子 session 送「接續」訊息，重掛逾時，照常等結果。
- 等待期間先拆掉監聽：回收子程序（stop → status closed）不可被當成異常結束；session 可能被清出記憶體，
  接續時在槽內用 get／reattach 取得現在的物件，送出前重新掛上監聽。
- 每件最多因額度接續 3 次，超過才當失敗回報。

### 自走迴圈撞額度
- 回覆是額度通知 → run 改 `paused`（last_error=usage_limit），**不算步數**；登記 `whenUsageResumes` → `resumeRun`。

### 觀測
- `GET /api/system/limiter` 多回 `usage: { paused, pauseUntil, reason, fiveHour, sevenDay }`。

## 不在這次範圍
- consult（同步諮詢）撞額度：維持現狀（標 error，PM 自行處理）。
- 排程任務回合中撞額度：維持現狀。
- server 在暫停期間重啟：外包的接續登記會遺失（與現有「重啟會丟在途外包」同一限制）；自走 run 由既有 autoResumeOnBoot 撿回。
- 排程在暫停期間觸發會排隊等開工；若暫停跨過下一次觸發（只有 7 天額度用完的多日暫停才可能），刷新後會跑兩次。目前排程都是每週一次，先不處理。
- 終端機 Claude Code 對話。
