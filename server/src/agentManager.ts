import { AgentSession, type Provider } from "./agentSession.js";
import {
  upsertSession, getSession, listSessions, deleteSession, appendMessage, setSessionClaudeId,
  setSessionCodexThread,
  getWorkspace, getAgentMemory,
  DEFAULT_WORKSPACE_ID, type SessionRecord,
} from "./store.js";
import { logActivity, summarizeTool } from "./store/activity.js";
import { parseLearnMarkers } from "./learningCapture.js";
import { createProposal, getCraftMemoryFor, getCategoryMemoryFor } from "./learningStore.js";
import { buildCapabilityBlockFor } from "./learningInjector.js";
import { readAgentDefinition, categoryFor } from "./agentLoader.js";
import { buildMCPConfigForWorkspace } from "./mcpDetector.js";
import { usageTracker } from "./usageTracker.js";
import { noteClaudeResult } from "./claudeHealth.js";
import { effortForAgent, interactiveModelFor } from "./models.js";
import { saveSessionPrompt, getSessionPrompt } from "./store/sessionPrompts.js";
import { noteRateLimited, withBackgroundSlot, unmarkShadow } from "./backgroundLimiter.js";
import { positiveMsFromEnv } from "./activityDeadline.js";
import { maybeDistillOnReclaim } from "./memoryDistiller.js";
import { maybeAutoTitle } from "./autoTitler.js";
import { maybeDigestOnReclaim, AUTOMATED } from "./sessionDigest.js";
import { parseHandoff, capHandoff } from "./handoffParser.js";
import { isHandoffIntent, handoffHint } from "./handoffIntent.js";
import { clearStateOnUserActivity } from "./store/sessionState.js";
import { findRelevantNotes, buildNotesContext } from "./notesRetrieval.js";
import { buildSkillPrimingBlock } from "./skillPriming.js";
import { ensureWorkspaceDir } from "./workspaceDir.js";
import { parseDispatchMarker, serializeDispatchItem } from "./dispatchParser.js";
import { createPendingAction, listPending, getActiveRunForSession } from "./store/autonomy.js";
import { dispatchNeedsApproval } from "./dispatchRisk.js";
import { notify } from "./notifier.js";
import { getProjectMemory } from "./store/projects.js";
import { getDelegationProgress } from "./store/delegationProgress.js";
import { detectGoalUpdates, updateGoal } from "./store/goals.js";
import { detectFollowups, createOutcomeCheck, hasOpenDuplicate } from "./store/outcomes.js";
import fs from "node:fs";
import path from "node:path";

/** 交接偵測 gate：同 GOAL_UPDATE——只認專案經理、有工作區；排程/受派等自動化場次不觸發。 */
export function shouldDetectHandoff(s: { agentId: string; workspaceId?: string; title: string }): boolean {
  return s.agentId === "agents-orchestrator" && !!s.workspaceId && !AUTOMATED.test(s.title);
}

/**
 * G1 — 從 PM 訊息偵測 AUTORUN 標記並 emit 確認事件給前端。
 * 格式：=== AUTORUN: <目標句> ===
 * Gate（仿 detectAndEnqueueDispatch）：只認 agents-orchestrator 的輸出；
 * 子 agent 常處理不可信外部內容（網頁/檔案），照抄標記不得觸發起 run。
 * 偵測到後 emit autonomy:event(kind:"autorun:pending", goal) 讓前端彈確認卡；
 * 使用者按確認才打 startRun 端點——不自動起 run（符合「不批 0 花費」原則）。
 */
export function detectAndEnqueueAutorun(
  sess: { id: string; agentId: string; workspaceId: string },
  content: string,
  io?: { emit: (event: string, payload: any) => void },
): void {
  if (sess.agentId !== "agents-orchestrator") return;  // orchestrator-only gate
  const m = /===\s*AUTORUN:\s*(.+?)\s*===/s.exec(content);
  if (!m) return;
  const goal = m[1].trim();
  if (!goal) return;  // 防空目標
  io?.emit("autonomy:event", { sessionId: sess.id, kind: "autorun:pending", goal });
}

/** 內部派工的自動放行器（server 啟動時由 index.ts 註冊，接 approvePendingAction）。
 *  未註冊（單元測試、未啟動）時退回舊行為：全部入待批。 */
let dispatchAutoApprover: ((actionId: string) => void) | null = null;
export function setDispatchAutoApprover(fn: ((actionId: string) => void) | null): void {
  dispatchAutoApprover = fn;
}

/** 從 PM 訊息偵測 DISPATCH 並入待批佇列（手動派工，runId 空）。
 *  去重：同 session 已有相同 summary 的 pending dispatch 則跳過。
 *  有自主 run 進行中時跳過（交給 autonomyRunner，避免雙重入列）。 */
export function detectAndEnqueueDispatch(
  sess: { id: string; agentId: string; workspaceId: string },
  content: string,
  io?: { emit: (event: string, payload: any) => void },
): void {
  if (sess.agentId !== "agents-orchestrator") return;
  if (getActiveRunForSession(sess.id)) return;
  const plan = parseDispatchMarker(content);
  if (!plan || !plan.items.length) return;
  const risk = dispatchNeedsApproval(plan.items);
  const autoRun = !risk.needs && dispatchAutoApprover !== null;
  const base = `派工給 ${plan.items.length} 位：${plan.items.map((i) => i.agentId).join("、")}`;
  const summary = risk.needs ? `${base}（需你批准：${risk.reasons.join("、")}）` : base;
  const detail = plan.items.map(serializeDispatchItem).join("\n");
  // 去重用 detail（含 task），避免「同 agent 不同 task」被誤判重複漏單
  if (listPending(sess.id).some((p) => p.kind === "dispatch" && p.detail === detail)) return;
  const pa = createPendingAction({
    sessionId: sess.id, workspaceId: sess.workspaceId, kind: "dispatch", risk: risk.needs ? "high" : "low",
    summary, detail,
  });
  // 內部工作（不對外）直接放行：走同一條核可路徑（CAS、台帳、回報 PM 都一樣），只是不等人按。
  if (autoRun) {
    try { dispatchAutoApprover!(pa.id); return; }
    catch (e: any) { console.warn("[agentManager] 自動放行派工失敗，改等使用者批准", e?.message || e); }
  }
  // A2：建立 pending 成功後立即 emit，讓前端 useAutonomy 現成 refresh 即時彈出批准卡
  //（沿用既有 autonomy:event 事件名，不新增事件型別）。
  io?.emit("autonomy:event", { sessionId: sess.id, kind: "pending:new" });
  // 員工化推播：手動派工待批 → Telegram（未設定 env 時 no-op；fire-and-forget）
  void notify({ kind: "待批", title: summary.slice(0, 80) });
}

const UPLOAD_DIR = path.join(process.cwd(), "data", "uploads");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/** 算出工作區的 cwd（不存在則建立）。mkdir 失敗不阻斷 session 啟動，回 undefined
 *  讓 AgentSession 退回 process.cwd() 預設行為。start/reattach 共用。 */
function resolveCwd(ws: { id: string; workingDir?: string } | undefined): string | undefined {
  if (!ws) return undefined;
  try {
    return ensureWorkspaceDir(ws);
  } catch (e: any) {
    console.warn(`[agentManager] ensureWorkspaceDir 失敗 ws=${ws.id}:`, e?.message || e);
    return undefined;
  }
}

// In-memory tally so /api/security/status can show "X sessions protected
// since dashboard start" without parsing logs.
export const securityStats = {
  startedAt: Date.now(),
  sessionsWithMcp: 0,
  sessionsWithoutMcp: 0,
  lastInjectionAt: 0 as number | 0,
  lastMcpNames: [] as string[],
};

function recordMcp(injected: boolean, names: string[]) {
  if (injected) {
    securityStats.sessionsWithMcp++;
    securityStats.lastInjectionAt = Date.now();
    securityStats.lastMcpNames = names;
  } else {
    securityStats.sessionsWithoutMcp++;
  }
}

// Capability injected into normal user-initiated chats. Lets the agent
// signal "this part should be handled by someone else" via a structured
// marker the frontend detects and turns into an Accept/Reject banner.
const FORK_CAPABILITY = `

# 你可以建議「分支」協作

如果在對話中你判斷某個子問題該交給其他專家處理(例如:你是行銷專家,但問題包含技術細節),可在回答**最末尾**加上分支標記:

\`\`\`
=== FORK: <agent-id> ===
原因: 一句話說明為什麼該由那位 agent 處理
---
要傳給那位 agent 的訊息(它會收到這段作為對話的第一句)
=== END FORK ===
\`\`\`

agent-id 是 dashboard 的識別碼。命名規則:部門 prefix + 角色,例如:
- design-ui-designer, design-brand-guardian, design-image-prompt-engineer
- engineering-code-reviewer, engineering-security-engineer, engineering-data-engineer
- marketing-content-creator, marketing-trend-researcher
- legal-contract-reviewer, finance-financial-analyst
- 各部門皆有 \`部門-角色\` 命名的 agent 可選

## 規則
- **謹慎使用** — 只在子問題明顯不在你專業範圍時才建議,別動不動就丟給別人
- 一次回答**最多 1 個分支建議**
- 使用者會看到提示並選擇接受或忽略,你只是「建議」
`;

/** agentManager.start 的額外選項。 */
export interface StartOpts {
  /**
   * 這個 session 沒有人即時回覆（派工子代理、排程、workflow 步驟、每日簡報）。會在 system prompt 最後
   * 加上無人值守收尾規則（UNATTENDED_TURN_POLICY）。由自主迴圈驅動的 PM（每回合都要用 ACTION 收尾）不要開。
   */
  unattended?: boolean;
}

// 對話中的學習標記能力。舊版要求「一行（< 200 字）」且解析端把超過 200 字的條目整條丟掉——
// 實測 161 條裡有 15 條（9%）因此無聲消失（最長 374 字）。新模型寫得更具體，放寬到 300 字建議、
// 600 字才丟（learningCapture.MAX_CONTENT_LEN）。
const LEARNING_CAPABILITY = `

# 學習能力（輸出學習標記）

如果在對話中你發現了**跨對話有長期價值**的東西，可在回答**最末尾**輸出學習標記，系統會收進「學習審核佇列」等使用者批准：

\`\`\`
=== LEARN kind=<下方四選一> ===
一到兩句、具體可執行的描述（建議 300 字內；可帶數字門檻或判準）
=== END LEARN ===
\`\`\`

kind 四選一（直接影響該條會落到哪個範圍）：
- \`fact\` — 關於使用者的事實（他是誰、專案背景、品牌規則）→ **限本工作區**
- \`craft\` — 你的工作手藝改進（下次該怎麼做更好）→ **預設限本工作區**（會綁定當下對話的工作區）
- \`domain\` — 你專業領域的**通用**新知識／演算法／趨勢（與任何客戶/專案無關）→ **跨工作區共享**
- \`calibration\` — 使用者對你的回饋（讚 / 改 / 否定）轉成的行為準則 → **限本工作區**

含**具體客戶名、品牌名、專案名、產品名**的條目不要標 \`domain\`——它會跨工作區共享，汙染其他客戶的對話；這類條目用 \`fact\` 或 \`craft\`，系統會自動鎖到當下工作區。

規則：每次回答最多 3 條；只記跨對話有用的；不記當下瑣事。
`;

/**
 * 工作環境說明（所有 Claude session）。dashboard 用 `--agent` 啟動同事，依 Claude Code 文件，
 * 這會讓同事的人設「整個取代」Claude Code 預設 system prompt——預設 prompt 裡關於自動壓縮、
 * 長任務不必提早收尾的說明也一併沒了。官方建議在會壓縮脈絡的 harness 裡明講，否則模型接近上限時
 * 可能自行提早收尾。對話開始日期也放這裡（Claude Code 會沿用對話第一次記錄的 system prompt，
 * 所以寫「開始於」而不是「今天是」）。
 */
export function workingEnvironmentBlock(now: Date): string {
  const date = now.toLocaleDateString("zh-TW", {
    timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  });
  return `

# 工作環境
- 這段對話開始於 ${date}（台北時間）。
- 你在 Claude Code 裡執行：對話接近脈絡上限時會自動壓縮，你可以接著做，不需要為了省 token 提早收尾或省略該做的步驟。
`;
}

/**
 * 無人值守收尾規則——改寫自 Anthropic「Prompting Claude Opus 5.5」的 Unattended agentic runs 範例。
 * Opus 5.5 在長任務中會主動回報進度，有些回報以文字結束回合；沒有人即時回覆的 session 會因此停在半途
 * （例如「資料齊了，接下來寫報告」就結束）。官方建議在 system prompt 最後點名這幾種不要的收尾，
 * 並保留「沒有使用者就無法往下」與「有風險/不可逆動作仍須確認」這兩種該停的情況。
 */
export const UNATTENDED_TURN_POLICY = `

# 收尾方式（使用者的長期指示）
這段工作沒有人即時在線上回覆你。你的訊息只要不含工具呼叫，這個回合就結束，工作也就停在那裡，直到有人叫你繼續。使用者看過你在他要的工作還沒做完時用這四種方式收尾，他都不要：
一、寫一大段已完成事項的總結，最後宣布下一步要做什麼，卻沒有工具呼叫，於是下一步從沒開始。
二、提議「如果你希望，我可以繼續……」，然後停下來等一個使用者不會給的回答。
三、列出一串要使用者決定的事，但照你自己的判斷，沒有一項會卡住其餘的工作。
四、覺得回合已經很長、或某個里程碑完成了，就認為這是回報的好時機而停下來。
進度說明歡迎，對未決事項的建議也歡迎，但請把它們和下一個工具呼叫放在同一則訊息裡，並繼續做所有不需要等使用者回答的部分。發現自己在邀請使用者改方向、或提議先等等時，刪掉那段，直接做下一件事。
使用者要的停下來只有兩種：沒有他就完全無法往下做，或擋住你的東西是刻意不讓你碰的。工作全部完成時，照任務要求的格式交出最終結果。這不影響有風險或不可逆的動作仍須確認的規則。
`;

const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes — evict closed/error sessions from memory
/** 閒置 Claude 子程序 TTL：超過後殺掉子程序，但保留 DB 紀錄與 claudeSessionId，
 *  下次 send() 可透過 --resume 無感恢復。可用 IDLE_SESSION_TTL_MS env 覆蓋（ms）。 */
const IDLE_SESSION_TTL_MS = process.env.IDLE_SESSION_TTL_MS
  ? Math.max(0, Number(process.env.IDLE_SESSION_TTL_MS))
  : 30 * 60 * 1000;

/** 把 tool_call/tool_result 事件寫進 activity_log。回傳寫入 row（供廣播）或 null。 */
export function recordToolActivity(
  sess: { id: string; agentId: string; workspaceId: string },
  evt: { type: string; payload: any },
) {
  try {
    if (evt.type === "tool_call") {
      let detail: string;
      try { detail = JSON.stringify(evt.payload.input); } catch { detail = String(evt.payload.input); }
      return logActivity({ workspaceId: sess.workspaceId, sessionId: sess.id, kind: "tool_call",
        summary: summarizeTool(evt.payload.name, evt.payload.input), detail });
    }
    if (evt.type === "tool_result") {
      return logActivity({ workspaceId: sess.workspaceId, sessionId: sess.id, kind: "tool_result",
        summary: evt.payload.status === "error" ? "工具錯誤" : "工具完成",
        status: evt.payload.status, detail: evt.payload.text || "" });
    }
  } catch (e: any) { console.warn("[agentManager] recordToolActivity", e?.message); }
  return null;
}

/**
 * 背景 session 的 busy 看門狗門檻（舊版：busy 超過 45 分鐘一律殺，不管它是不是還在做事）。
 * 改成看活動：busy 且連續 AUTONOMY_BUSY_IDLE_MS（預設 25 分鐘）沒有任何事件才判定卡住；
 * AUTONOMY_BUSY_WATCHDOG_MS（預設 150 分鐘）是絕對上限。兩者都刻意大於派工層的逾時
 *（外包 idle 15／上限 120 分鐘），讓派工層先處理（回報 PM＋中止），看門狗只當最後保險。
 */
export function getBusyWatchdogLimits(env: Record<string, string | undefined> = process.env): { idleMs: number; hardMs: number } {
  return {
    idleMs: positiveMsFromEnv(env.AUTONOMY_BUSY_IDLE_MS, 25 * 60 * 1000),
    hardMs: positiveMsFromEnv(env.AUTONOMY_BUSY_WATCHDOG_MS, 150 * 60 * 1000),
  };
}

export class AgentManager {
  private sessions = new Map<string, AgentSession>();
  /** 建立／重建 session 物件時的通知（即時轉送靠它把 listener 搬到新物件，見 sessionForwarding.ts）。 */
  private registeredListeners = new Set<(sessionId: string) => void>();
  onSessionRegistered(cb: (sessionId: string) => void): () => void {
    this.registeredListeners.add(cb);
    return () => { this.registeredListeners.delete(cb); };
  }
  private notifyRegistered(sessionId: string): void {
    for (const cb of this.registeredListeners) { try { cb(sessionId); } catch (e: any) { console.warn("[agentManager] onSessionRegistered", e?.message || e); } }
  }
  // Track when each session was closed (epoch ms). Used for idle eviction.
  private sessionClosedAt = new Map<string, number>();
  /** Session-level note dedup: noteIds already injected for each sessionId.
   *  Prevents the same note from being re-injected in every turn of the same session. */
  private injectedNotesBySession = new Map<string, Set<string>>();
  // F4: track when background sessions started being busy (for watchdog)
  private busySince = new Map<string, number>();
  /** 每個 session 最後一次發出任何事件的時間——busy 看門狗據此分辨「還在做事」與「卡住」。 */
  private lastEventAt = new Map<string, number>();
  /** reattach 時重新產生額外 prompt 的函式（agentId → builder），見 registerSeedBuilder。 */
  private seedBuilders = new Map<string, (workspaceId: string, sessionId: string) => string>();
  /** PM 輸出交接單時的處理函式（routes/sessions.ts 註冊，避免循環 import），見 handoffService.performHandoff。 */
  private handoffHandler?: (fromId: string, doc: string, io: any) => void;
  /** 按 🔁 交接鈕的回合：sessionId → 這回合最後一則回覆／是否已交接（回合結束沒交接就保底）。 */
  private forcedHandoff = new Map<string, { last: string; done: boolean }>();

  /** 標記這一回合是按鈕強制交接（send 的 forceHandoff 會呼叫；測試也直接用）。 */
  markForcedHandoff(sessionId: string): void {
    this.forcedHandoff.set(sessionId, { last: "", done: false });
  }
  /** 模型 → { 回報過的 session 數, 最後時間 }（modelsSeen 用）。 */
  private modelStats = new Map<string, { sessions: number; lastSeenAt: number }>();
  private io?: any;

  /**
   * 可注入的同事記憶蒸餾鉤子（測試時替換，避免打真 LLM）。
   * 預設實作：以 withBackgroundSlot 包住 maybeDistillOnReclaim，背景非阻塞、fail-safe。
   */
  _distillHook: (sessionId: string, workspaceId: string, agentId: string) => void = (sid, wsId, aid) => {
    withBackgroundSlot(() => maybeDistillOnReclaim(sid, wsId, aid))
      .catch((e: any) => console.warn(`[agentManager] reclaim distill error ${sid.slice(0, 8)}:`, e?.message || e));
    // 專案經理對話「停在哪」摘要（只對互動式 PM 場次跑，其餘在 maybeDigestOnReclaim 內直接略過）
    withBackgroundSlot(() => maybeDigestOnReclaim(sid), { label: "digest" })
      .catch((e: any) => console.warn(`[agentManager] reclaim digest error ${sid.slice(0, 8)}:`, e?.message || e));
  };

  setIo(io: any) { this.io = io; }

  constructor() {
    // Run idle-session cleanup every 5 minutes in the background.
    setInterval(() => this.cleanupIdleSessions(), 5 * 60 * 1000).unref();
  }

  private cleanupIdleSessions() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (session.status === "closed" || session.status === "error") {
        // 已關閉/錯誤的 session — 達到記憶體 TTL 後從 Map 清除
        const closedAt = this.sessionClosedAt.get(id) ?? 0;
        if (now - closedAt > SESSION_TTL_MS) {
          session.removeAllListeners();
          this.sessions.delete(id);
          this.sessionClosedAt.delete(id);
          this.injectedNotesBySession.delete(id);
          this.lastEventAt.delete(id);
          console.log(`[agentManager] evicted closed session ${id.slice(0, 8)} from memory`);
        }
      } else if (session.status === "idle" && session.provider === "claude") {
        // 閒置 Claude 子程序 TTL 回收：
        // - 只殺子程序（stop()），DB 紀錄與 claudeSessionId 完整保留
        // - session 留在 Map 中（status 已變 "closed"），下次 send() 仍可找到它
        //   並透過 spawnClaudeChild() → --resume 無感恢復
        // - 絕不回收 busy 狀態（正在執行的對話）
        if (now - session.lastActivityAt > IDLE_SESSION_TTL_MS) {
          this.reclaimClaudeSubprocess(id, session, now, "TTL-killed");
        }
      }
    }
    // F4: Busy watchdog — kill background sessions that are stuck (busy with no activity) or busy past the hard cap
    const { idleMs: busyIdleMs, hardMs: busyHardMs } = getBusyWatchdogLimits();
    for (const [id, session] of this.sessions) {
      if (session.status === "busy" && (session as any)._isBackground) {
        const bs = this.busySince.get(id);
        if (!bs) continue;
        const quietMs = now - Math.max(this.lastEventAt.get(id) ?? 0, bs);
        const busyMs = now - bs;
        if (quietMs > busyIdleMs || busyMs > busyHardMs) {
          const why = quietMs > busyIdleMs
            ? `連續 ${Math.round(quietMs / 60000)} 分鐘沒有任何活動`
            : `busy ${Math.round(busyMs / 60000)} 分鐘，超過上限`;
          console.warn(`[agentManager] busy watchdog: killing background session ${id.slice(0, 8)}（${why}）`);
          this.busySince.delete(id);
          unmarkShadow(id); // watchdog 殺掉逾時仍 busy 的 shadow 子程序 → 一併解除標記，否則永不回收=只增不減
          session.stop();
          this.sessionClosedAt.set(id, now);
        }
      }
    }
  }

  /**
   * 回收一個 idle Claude 子程序的共用實作（TTL 路徑與 dispatch reclaim 路徑共用）：
   * - 只殺子程序（stop()），DB 紀錄與 claudeSessionId 完整保留，下次 send() 走 --resume 無感恢復
   * - 記錄 sessionClosedAt，讓既有的記憶體清除路徑接手
   * - 觸發同事記憶蒸餾（背景 fail-safe 旁路，不可讓回收流程崩）
   * @param source 僅供 log 區分來源（如 "TTL-killed" / "dispatch-reclaimed"）
   */
  private reclaimClaudeSubprocess(id: string, session: AgentSession, now: number, source: string) {
    unmarkShadow(id); // F4: 僅對確實 mark 過的 shadow session 生效（未 mark 為 no-op）
    session.stop(); // 殺子程序，session.status 設為 "closed"
    this.sessionClosedAt.set(id, now); // 讓既有的記憶體清除路徑接手
    console.log(`[agentManager] ${source} idle claude subprocess for session ${id.slice(0, 8)}`);
    // 同事記憶自動蒸餾：背景 fail-safe 旁路，不可讓回收流程崩
    const wsId = (session as any).workspaceId as string | undefined;
    const agentId = (session as any).agentId as string | undefined;
    if (wsId && agentId) {
      try {
        this._distillHook(id, wsId, agentId);
      } catch (e: any) {
        console.warn(`[agentManager] _distillHook error for ${id.slice(0, 8)}:`, e?.message || e);
      }
    }
  }

  /**
   * 派工子 session 拿到結果後立即回收其 claude 子程序（不必等 idle TTL）。
   * 一批派工可能同時有 3-5 個子程序（每個數百 MB），拿到 result 就該立刻釋放，
   * 而非白佔記憶體到 30 分鐘的 TTL 才回收。
   *
   * - 找不到 session → false
   * - 非 idle（busy=可能已被使用者透過「開啟對話」接手深聊；closed/error=已回收或已終態，
   *   重複回收會重複觸發蒸餾並重置 closedAt）→ 保守跳過、false
   * - provider !== "claude"（無常駐子程序可回收）→ false
   * - idle 的 claude session → 與 TTL 路徑完全相同的回收（stop + closedAt + 蒸餾）→ true
   *
   * 回收後 session 仍留在 Map、DB 與 claudeSessionId 完整保留，下次 send() 走 --resume 無感恢復。
   */
  reclaimSubprocess(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.status !== "idle") return false; // 只回收確定 idle 的（busy=接手深聊中；closed=避免重複蒸餾）
    if (session.provider !== "claude") return false; // 非 claude 無常駐子程序
    this.reclaimClaudeSubprocess(sessionId, session, Date.now(), "dispatch-reclaimed");
    return true;
  }

  list(): SessionRecord[] {
    return listSessions().map((rec) => {
      const live = this.sessions.get(rec.id);
      return live ? { ...rec, ...{ /* live status overrides */ } } : rec;
    });
  }

  liveStatus(sessionId: string) {
    const s = this.sessions.get(sessionId);
    return s ? s.status : "closed";
  }

  start(
    agentId: string,
    title?: string,
    extraSystemPrompt?: string,
    workspaceId?: string,
    enableAutoFork: boolean = true,
    provider: Provider = "claude",
    projectId?: string,
    opts: StartOpts = {},
  ): AgentSession {
    const wsId = workspaceId || DEFAULT_WORKSPACE_ID;
    const unattended = !!opts.unattended;
    const combined = this.composeSystemPrompt({
      agentId, wsId, extra: extraSystemPrompt || "", enableAutoFork, provider, projectId, unattended,
    });

    const ws = getWorkspace(wsId);
    const mcpConfig = provider === "claude" ? buildMCPConfigForWorkspace(ws?.enabledMcps || [], ws?.chromeCdpPort) : null;
    if (mcpConfig) {
      const names = Object.keys(JSON.parse(mcpConfig).mcpServers || {});
      console.log(`[agentManager] start session=${agentId} provider=${provider} mcp=${names.join(",")}`);
      recordMcp(true, names);
    } else {
      console.log(`[agentManager] start session=${agentId} provider=${provider} mcp=(none)`);
      recordMcp(false, []);
    }
    // 沙箱：把 agent 的 cwd 指向工作區目錄（不存在則建立）。
    const cwd = resolveCwd(ws);
    const session = new AgentSession(agentId, undefined, combined || undefined, mcpConfig || undefined, provider, cwd);
    this.applyModelSettings(session, agentId, provider);
    // Stash workspace id on session so attachPersistence can append memory
    (session as any).workspaceId = wsId;
    const now = Date.now();
    upsertSession({
      id: session.id,
      workspaceId: wsId,
      agentId,
      title: title || `${agentId} 對話`,
      provider,
      projectId,
      createdAt: now,
      updatedAt: now,
      messages: [],
    });
    // 存 system prompt 配方，reattach 時才能重建（見 store/sessionPrompts.ts）。
    try {
      saveSessionPrompt(session.id, { extra: extraSystemPrompt || "", flags: { autoFork: enableAutoFork, unattended } });
    } catch (e: any) {
      console.warn(`[agentManager] saveSessionPrompt 失敗 ${session.id.slice(0, 8)}:`, e?.message || e);
    }
    this.sessions.set(session.id, session);
    // F4: mark background sessions for busy watchdog
    if (!enableAutoFork) {
      (session as any)._isBackground = true;
    }
    this.attachPersistence(session);
    this.notifyRegistered(session.id);
    return session;
  }

  /**
   * 組出 session 的完整附加 system prompt（工作區記憶、同事記憶、手藝/類能力、專案記憶、專屬瀏覽器、
   * FORK、LEARN、工作環境、無人值守收尾規則）。start 與 reattach 共用——reattach 會帶入最新記憶。
   */
  private composeSystemPrompt(p: {
    agentId: string; wsId: string; extra: string; enableAutoFork: boolean;
    provider: Provider; projectId?: string; unattended: boolean;
  }): string {
    const { agentId, wsId, extra, enableAutoFork, provider, projectId, unattended } = p;

    // Inject workspace memory if any. This lets agents accumulate knowledge
    // across sessions in the same workspace.
    const memory = getWorkspace(wsId)?.memory || "";
    let memoryBlock = "";
    if (memory.trim()) {
      memoryBlock = `\n\n# 你對這個工作區的累積記憶\n以下是過去對話中你已經學到、確認過的事實。請以此為前提繼續對話,不需要重新確認:\n\n${memory}\n`;
    }

    // Layer 2: agent × workspace 同事記憶 — 這位 agent 對這個使用者在這個
    // 工作區累積的個人理解。透過 memoryDistiller 蒸餾或使用者手動編輯。
    const agentMem = getAgentMemory(wsId, agentId);
    let agentMemoryBlock = "";
    if (agentMem && agentMem.content.trim()) {
      agentMemoryBlock = `\n\n# 你對這位使用者的個人理解(同事記憶)\n以下是你跟這位使用者過去合作中累積的關鍵理解 — 包含他是誰、進行中的專案、他的偏好、過去的關鍵決定。請以此為基礎繼續合作,**不要每次都重新自我介紹或重新詢問同樣的事**:\n\n${agentMem.content.trim()}\n`;
    }

    // 專案記憶：若此 session 歸屬某專案，注入該專案的持久記憶/狀態。
    let projectMemoryBlock = "";
    if (projectId) {
      const pm = getProjectMemory(projectId);
      if (pm && pm.trim()) {
        projectMemoryBlock = `\n\n# 本專案的記憶 / 狀態\n以下是這個專案累積的決策、狀態與脈絡，請以此為前提繼續：\n\n${pm.trim()}\n`;
      }
    }

    // 工作區若有專屬登入 Chrome（chromeCdpPort + 勾了 playwright），明確告訴 agent：
    // playwright 已自動連到那個 Chrome、直接用工具操作，**不要自己拿 shell 開新 chrome**。
    // 起因：agent 有 bash 工具 + bypassPermissions，會自作聰明 spawn 一個新 profile 的
    // chrome，結果使用者要再登一次（明明已經登好了）。這段是治本。
    let chromeBrowserBlock = "";
    const wsRecForChrome = getWorkspace(wsId);
    if (wsRecForChrome?.chromeCdpPort && (wsRecForChrome.enabledMcps || []).includes("playwright")) {
      chromeBrowserBlock = `\n\n# 🌐 本工作區已備好專屬瀏覽器（已登入）—— 直接用 playwright，不要自己開

使用者已經在本工作區啟動一個專屬 Chrome（CDP port ${wsRecForChrome.chromeCdpPort}）並登入相關帳號（例如 露天/蝦皮/FB Marketplace/IG 等）。**\`playwright\` MCP 已透過 \`--cdp-endpoint\` 自動連到那個 Chrome**——零設定。

**要操作瀏覽器時**：直接呼叫 \`playwright\` 提供的工具（\`browser_navigate\`、\`browser_snapshot\`、\`browser_click\`、\`browser_type\` 等），它會操作那個**已登入**的視窗。

⚠️ **嚴禁**：
- 不要用 bash/shell/cmd 自己跑 \`chrome.exe\`、不要設新的 \`--user-data-dir\` 或 \`--remote-debugging-port\`
- 不要呼叫 playwright 的 \`launch\` 類工具開新瀏覽器
- 不要假設要重新登入——使用者已經登入好了；你直接 navigate 過去就會看到已登入狀態

若 playwright 工具回錯（例如「未連線」），請直接告訴使用者：「專屬 Chrome 可能未啟動，請到工作區設定按『🌐 啟動專屬 Chrome』」，**不要自己嘗試啟動**。
`;
    }

    // Skill priming:從 agent-skill-map.json 拿這位 agent 應該特別善用的 3-5
    // 個 skill,在 system prompt 開頭點名讓 LLM 更容易觸發。
    const skillPrimingBlock = buildSkillPrimingBlock(agentId);
    // v2：手藝記憶與類能力記憶現在是 workspace-aware。
    // - global / legacy-global 條目：跨工作區可見（legacy 是遷移前的全域記憶，待使用者重審）
    // - workspace 條目：只對該工作區的 agent 可見
    // start() 與 reattach() 都會重建這些區塊；Claude Code 會沿用對話第一個請求記錄下來的
    // system prompt，新內容在對話被壓縮後（或新對話）生效。
    const craftBlock = buildCapabilityBlockFor(
      getCategoryMemoryFor(categoryFor(agentId), wsId),
      getCraftMemoryFor(agentId, wsId),
    );

    let combined = extra + skillPrimingBlock + craftBlock + memoryBlock + agentMemoryBlock + projectMemoryBlock
      + chromeBrowserBlock + (enableAutoFork ? FORK_CAPABILITY : "") + LEARNING_CAPABILITY;

    if (provider === "claude") {
      combined += workingEnvironmentBlock(new Date());
      // 無人值守收尾規則依官方建議放在 system prompt 最後，且只給沒有人即時回覆的背景 session。
      if (unattended) combined += UNATTENDED_TURN_POLICY;
    }

    // Codex doesn't have native --agent loading like Claude does. Inject
    // the agent's persona definition into the system prompt manually.
    if (provider === "codex") {
      const def = readAgentDefinition(agentId);
      if (def) {
        combined = `# 你的角色:${def.name}\n\n${def.body}\n\n${combined}`;
      }
    }
    return combined;
  }

  /** 互動模型與 effort：專案經理預設 high、其他用模型預設；DASHBOARD_MODEL_PM/AGENT 可指定模型。 */
  private applyModelSettings(session: AgentSession, agentId: string, provider: Provider): void {
    if (provider !== "claude") return;
    session.effort = effortForAgent(agentId);
    session.modelOverride = interactiveModelFor(agentId);
  }

  /**
   * 註冊「某 agent 的額外 prompt 要在 reattach 時重新產生」的函式（例如專案經理的派工手冊＋
   * 團隊名單＋目標帳本，重新產生才拿得到最新的同事與目標）。由 routes/sessions 註冊，避免循環依賴。
   */
  registerSeedBuilder(agentId: string, build: (workspaceId: string, sessionId: string) => string): void {
    this.seedBuilders.set(agentId, build);
  }

  /** 註冊交接處理函式（routes/sessions.ts 模組載入時呼叫）。 */
  registerHandoffHandler(fn: (fromId: string, doc: string, io: any) => void): void {
    this.handoffHandler = fn;
  }

  reattach(sessionId: string): AgentSession | undefined {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const rec = getSession(sessionId);
    if (!rec) return;
    // Re-build MCP config so baseline (shellward) gets re-injected. Without
    // this, resumed Claude sessions skipped baseline guards entirely.
    const ws = getWorkspace(rec.workspaceId);
    const mcpConfig = rec.provider === "claude" ? buildMCPConfigForWorkspace(ws?.enabledMcps || [], ws?.chromeCdpPort) : null;
    if (mcpConfig) {
      const names = Object.keys(JSON.parse(mcpConfig).mcpServers || {});
      console.log(`[agentManager] reattach session=${rec.agentId} provider=${rec.provider} mcp=${names.join(",")}`);
      recordMcp(true, names);
    }
    // 重建 system prompt：舊版這裡傳 undefined，喚醒的 process 不帶任何 dashboard 指示，
    // 對話一壓縮，記憶/學習/派工手冊全部消失。沒有配方的舊 session 退回只帶基本區塊（仍比空的好）。
    let combined: string | undefined;
    try {
      const recipe = getSessionPrompt(rec.id);
      const builder = this.seedBuilders.get(rec.agentId);
      let extra = recipe?.extra ?? "";
      if (builder) {
        try { extra = builder(rec.workspaceId, sessionId); } catch (e: any) {
          console.warn(`[agentManager] seed builder 失敗 ${rec.agentId}:`, e?.message || e);
        }
      }
      combined = this.composeSystemPrompt({
        agentId: rec.agentId,
        wsId: rec.workspaceId,
        extra,
        enableAutoFork: recipe?.flags.autoFork ?? false,
        provider: rec.provider,
        projectId: rec.projectId,
        unattended: !!recipe?.flags.unattended,
      }) || undefined;
    } catch (e: any) {
      console.warn(`[agentManager] reattach 重建 system prompt 失敗 ${rec.id.slice(0, 8)}:`, e?.message || e);
    }
    // 沙箱：resume 既有對話時同樣把 cwd 指回工作區目錄。
    const cwd = resolveCwd(ws);
    const session = new AgentSession(rec.agentId, rec.id, combined, mcpConfig || undefined, rec.provider, cwd);
    this.applyModelSettings(session, rec.agentId, rec.provider);
    if (rec.claudeSessionId) (session as any).claudeSessionId = rec.claudeSessionId;
    if (rec.codexThreadId) (session as any).codexThreadId = rec.codexThreadId;
    (session as any).workspaceId = rec.workspaceId;
    this.sessions.set(session.id, session);
    this.attachPersistence(session);
    this.notifyRegistered(session.id);
    return session;
  }

  /** CLI 回報的實際模型（未知回 undefined）。 */
  liveModel(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.model;
  }

  /** 這次 server 啟動以來，各模型被回報的次數與最後時間——一眼看出同事們實際跑在哪個模型。 */
  modelsSeen(): { model: string; sessions: number; lastSeenAt: number }[] {
    return [...this.modelStats.entries()]
      .map(([model, v]) => ({ model, sessions: v.sessions, lastSeenAt: v.lastSeenAt }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  get(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  send(sessionId: string, text: string, opts: { forceHandoff?: boolean } = {}): { ok: boolean; injectedNotes?: { title: string }[]; turnId?: number } {
    const s = this.sessions.get(sessionId) || this.reattach(sessionId);
    if (!s) return { ok: false };

    // Refresh MCP config from current workspace state — picks up enabledMcps
    // changes made AFTER session was created (e.g. user just enabled
    // playwright in workspace settings, an existing session should immediately
    // get the new tool, no restart needed).
    const wsIdForMcp = (s as any).workspaceId as string | undefined;
    if (s.provider === "claude" && wsIdForMcp) {
      const ws = getWorkspace(wsIdForMcp);
      const fresh = buildMCPConfigForWorkspace(ws?.enabledMcps || [], ws?.chromeCdpPort);
      if (fresh !== s.mcpConfigJson) {
        // 搶救佇列：stop() 會清空 queue，但佇列訊息已落庫。
        // 先取快照，stop() 後重新 send（AgentSession.send，不重複落庫），
        // 確保 MCP 重生不丟失已排隊但尚未送達的訊息。
        const savedQueue = [...s.queuedMessages];
        const oldNames = s.mcpConfigJson ? Object.keys(JSON.parse(s.mcpConfigJson).mcpServers || {}) : [];
        const newNames = fresh ? Object.keys(JSON.parse(fresh).mcpServers || {}) : [];
        console.log(`[agentManager] session=${sessionId.slice(0, 8)} MCP refresh: ${oldNames.join(",") || "(none)"} → ${newNames.join(",") || "(none)"}`);
        s.mcpConfigJson = fresh || undefined;
        // Force respawn so next claude invocation picks up new --mcp-config
        s.stop();
        // 把搶救的佇列訊息重新注入（順序保留），當前訊息最後 enqueue。
        for (const msg of savedQueue) {
          s.send(msg);
        }
      }
    }

    // Auto-inject relevant workspace notes into what we actually send to claude.
    // Session-level dedup: each note is injected at most once per session.
    const wsId = (s as any).workspaceId as string | undefined;
    let augmented = text;
    let injectedNotes: { title: string }[] = [];
    if (wsId && !text.includes("<context source=")) {
      // skip injection if user already attached notes manually
      const relevant = findRelevantNotes(wsId, text, 2);
      if (relevant.length > 0) {
        // Filter out notes already injected for this session
        const alreadyInjected = this.injectedNotesBySession.get(sessionId) ?? new Set<string>();
        const fresh = relevant.filter((n) => !alreadyInjected.has(n.id));
        if (fresh.length > 0) {
          // 只把「實際納入 context」的 note 標記為已注入——4000 字總量上限可能把
          // 後段 note 整塊丟掉，若一律標記已注入，被丟掉的會永遠不再重試。
          const { text: ctx, included } = buildNotesContext(fresh);
          if (included.length > 0) {
            augmented = `${ctx}\n\n${text}`;
            injectedNotes = included.map((n) => ({ title: n.title }));
            // Record injected noteIds for this session（僅真正納入的）
            const updated = new Set(alreadyInjected);
            for (const n of included) updated.add(n.id);
            this.injectedNotesBySession.set(sessionId, updated);
          }
        }
      }
    }

    // 先送（或排隊）再落庫：只有 session 確實接受了訊息（sent / queued，兩者都保證
    // 最終會送達模型——busy 現在會排隊、回 idle 抽乾）才把使用者訊息寫入 DB。
    // 這樣杜絕舊有的「落庫了但因 busy 被丟棄、永遠不會送」的 DB↔模型永久分岔。
    // 唯一不落庫的情況是 rejected（佇列爆滿的異常保護），此時本就沒送出。
    // 交接：專案經理＋（按鈕 或 文字像要交接）→ 附提醒逼它輸出 HANDOFF 區塊（只送模型、不落庫）。
    const isPm = s.agentId === "agents-orchestrator";
    const forced = isPm && !!opts.forceHandoff;
    if (isPm && (forced || isHandoffIntent(text))) augmented = `${augmented}\n\n${handoffHint(forced)}`;
    const result = s.send(augmented);
    if (result === "rejected") {
      return { ok: false };
    }
    if (forced) this.markForcedHandoff(sessionId);
    // 透傳這一回合的 turnId 給等待端（send 為同步，此刻 lastTurnId 即這則的 turnId）。
    // 舊/假 session 無 lastTurnId → undefined，等待端會走向後相容全收路徑。
    const turnId = (s as any).lastTurnId as number | undefined;

    // Persist the original (clean) user message — don't bloat history with
    // auto-injected note context.
    appendMessage(sessionId, { role: "user", content: text, ts: Date.now() });
    clearStateOnUserActivity(sessionId); // 回話了：「等你回覆／擱置」等舊狀態失效
    return { ok: true, injectedNotes, turnId };
  }

  stop(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.stop();
      this.sessionClosedAt.set(sessionId, Date.now());
    }
    this.sessions.delete(sessionId);
    this.sessionClosedAt.delete(sessionId);
    this.injectedNotesBySession.delete(sessionId);
    this.lastEventAt.delete(sessionId);
  }

  remove(sessionId: string) {
    this.stop(sessionId);
    deleteSession(sessionId);
  }

  private attachPersistence(s: AgentSession) {
    let buffer = "";
    let assistantPersisted = false;
    s.on("event", (evt) => {
      this.lastEventAt.set(s.id, Date.now()); // busy 看門狗：任何事件都代表「還在動」
      if (evt.type === "model" && typeof evt.payload === "string") {
        const st = this.modelStats.get(evt.payload) ?? { sessions: 0, lastSeenAt: 0 };
        st.sessions++;
        st.lastSeenAt = Date.now();
        this.modelStats.set(evt.payload, st);
        console.log(`[agentManager] session ${s.id.slice(0, 8)} (${s.agentId}) model=${evt.payload}${s.effort ? ` effort=${s.effort}` : ""}`);
      }
      // Track when session reaches a terminal state for idle eviction.
      if (evt.type === "status" && (evt.payload === "closed" || evt.payload === "error")) {
        this.forcedHandoff.delete(s.id); // 強制交接回合中斷：放棄保底，免得下一回合誤交接
        if (!this.sessionClosedAt.has(s.id)) {
          this.sessionClosedAt.set(s.id, Date.now());
        }
      }
      // F4: track busySince for busy watchdog
      if (evt.type === "status") {
        if (evt.payload === "busy") {
          if (!this.busySince.has(s.id)) {
            this.busySince.set(s.id, Date.now());
          }
        } else {
          this.busySince.delete(s.id);
        }
      }
      if (evt.type === "delta") {
        buffer += evt.payload;
      } else if (evt.type === "message") {
        appendMessage(s.id, { role: "assistant", content: evt.payload.content, ts: Date.now() });
        if (s.claudeSessionId) setSessionClaudeId(s.id, s.claudeSessionId);
        if (s.codexThreadId) setSessionCodexThread(s.id, s.codexThreadId);
        assistantPersisted = true;
        // Detect LEARN markers — create proposals for user review
        const wsId = (s as any).workspaceId as string | undefined;
        if (wsId) {
          const drafts = parseLearnMarkers(String(evt.payload.content));
          for (const d of drafts) {
            try {
              createProposal({
                agentId: s.agentId,
                workspaceId: wsId,
                kind: d.kind,
                scope: d.scope,
                content: d.content,
                source: `conversation:${s.id}`,
              });
            } catch (e: any) {
              console.warn(`[agentManager] createProposal failed:`, e?.message || e);
            }
          }
        }
        // 手動派工：偵測 PM 輸出的 DISPATCH 標記 → 寫入 server 待批佇列（根治 client localStorage 競態）。
        const wsForDispatch = (s as any).workspaceId as string | undefined;
        if (wsForDispatch) {
          try { detectAndEnqueueDispatch({ id: s.id, agentId: s.agentId, workspaceId: wsForDispatch }, String(evt.payload.content), this.io); }
          catch (e: any) { console.warn("[agentManager] detectAndEnqueueDispatch", e?.message); }
        }
        // G1：偵測 PM 輸出的 AUTORUN 標記 → emit 確認事件給前端彈一鍵起自走確認卡。
        // Gate 在 detectAndEnqueueAutorun 內部（只認 orchestrator）。
        if (wsForDispatch) {
          try { detectAndEnqueueAutorun({ id: s.id, agentId: s.agentId, workspaceId: wsForDispatch }, String(evt.payload.content), this.io); }
          catch (e: any) { console.warn("[agentManager] detectAndEnqueueAutorun", e?.message); }
        }
        // 交接：PM 輸出 HANDOFF 標記 → 存交接單、開新對話並通知前端切換（handoffService）。
        // 整段包 try/catch：任何例外都不能影響上面已完成的存檔，以及後續串流/佇列/回收。
        // 先解析再查標題：getSession 會載入整場訊息，不要每則 assistant 訊息都付這個成本。
        try {
          const content = String(evt.payload.content);
          const forced = this.forcedHandoff.get(s.id);
          if (forced && content.trim()) forced.last = content;
          const doc = s.agentId === "agents-orchestrator" && wsForDispatch ? parseHandoff(content) : null;
          if (doc && shouldDetectHandoff({ agentId: s.agentId, workspaceId: wsForDispatch, title: getSession(s.id)?.title ?? "" })) {
            if (forced) forced.done = true;
            this.handoffHandler?.(s.id, doc, this.io);
          }
        } catch (e: any) { console.warn("[agentManager] handoff", e?.message || e); }
        // 目標帳本：偵測 PM 輸出的 GOAL_UPDATE 標記 → 直接更新目標現值（低風險自動化）。
        // 邊界（安全）：只認 orchestrator 的輸出——goals block 只注入 PM，子 agent 沒有
        // 正當理由改目標；且子 agent 常處理不可信外部內容（網頁/檔案），若照抄了內容裡的
        // 標記不能讓它觸發 DB 寫入。同時要求 workspaceId 存在並傳入 updateGoal 驗證，
        // 杜絕跨工作區誤改。
        if (s.agentId === "agents-orchestrator" && wsForDispatch) {
          try {
            const goalHits = detectGoalUpdates(String(evt.payload.content));
            for (const goalHit of goalHits) {
              try {
                const updated = updateGoal(goalHit.goalId, { currentValue: goalHit.newValue }, wsForDispatch);
                if (updated) {
                  const row = logActivity({ workspaceId: wsForDispatch, sessionId: s.id, kind: "goal_update", summary: `目標現值更新：${updated.title} → ${goalHit.newValue}` });
                  this.io?.emit("activity:event", row);
                }
              } catch (e: any) { console.warn("[agentManager] detectGoalUpdates item", e?.message); }
            }
          } catch (e: any) { console.warn("[agentManager] detectGoalUpdates", e?.message); }
          // 成效回訪：偵測 PM 輸出的 FOLLOWUP 標記 → 掛一筆到期回訪（第 2 層經營迴路地基）。
          // 同 gate（只認 orchestrator + 有 workspaceId）：goals/outcomes block 只注入 PM，
          // 子 agent 常處理不可信外部內容，不能讓照抄的標記觸發 DB 寫入。壞標記靜默略過。
          try {
            const fus = detectFollowups(String(evt.payload.content));
            for (const fu of fus) {
              try {
                // 去重：同工作區已有未結案（pending/notified）且描述完全相同的回訪 → skip
                // （PM 在多個回合重複吐同一標記時不重複掛，也不 log activity）。
                if (hasOpenDuplicate(wsForDispatch, fu.description)) continue;
                const dueAt = Date.now() + fu.days * 24 * 60 * 60 * 1000;
                const oc = createOutcomeCheck({ workspaceId: wsForDispatch, description: fu.description, dueAt });
                const row = logActivity({ workspaceId: wsForDispatch, sessionId: s.id, kind: "outcome_create", summary: `成效回訪已掛：${fu.days}d｜${oc.description.slice(0, 60)}` });
                this.io?.emit("activity:event", row);
              } catch (e: any) { console.warn("[agentManager] detectFollowups item", e?.message); }
            }
          } catch (e: any) { console.warn("[agentManager] detectFollowups", e?.message); }
        }
        buffer = "";
      } else if (evt.type === "result") {
        if (buffer && !assistantPersisted) {
          appendMessage(s.id, { role: "assistant", content: buffer, ts: Date.now() });
          if (s.claudeSessionId) setSessionClaudeId(s.id, s.claudeSessionId);
        }
        buffer = "";
        assistantPersisted = false;
        // 按鈕強制交接的保底：PM 沒照格式輸出 HANDOFF → 拿這回合最後一則回覆當交接單照樣交接。
        const forced = this.forcedHandoff.get(s.id);
        if (forced) {
          this.forcedHandoff.delete(s.id);
          try {
            const wsF = (s as any).workspaceId as string | undefined;
            if (!forced.done && forced.last && shouldDetectHandoff({ agentId: s.agentId, workspaceId: wsF, title: getSession(s.id)?.title ?? "" })) {
              console.log(`[agentManager] ${s.id.slice(0, 8)} 交接鈕回合沒有 HANDOFF 標記 → 以最後回覆保底交接`);
              this.handoffHandler?.(s.id, capHandoff(forced.last), this.io);
            }
          } catch (e: any) { console.warn("[agentManager] forced handoff", e?.message || e); }
        }
        // 登入健康度判讀：明確的登入錯誤 → 全站橫幅 + Telegram；成功 → 恢復（見 claudeHealth.ts）。
        try { noteClaudeResult(evt.payload); } catch {}
        usageTracker.recordTurn(evt.payload);
        // background auto-titler: kicks in once after first turn
        setTimeout(() => maybeAutoTitle(s.id, (sid, title) => this.io?.emit("session:titled", { sessionId: sid, title })), 500);
      } else if (evt.type === "tool_image") {
        // MCP 工具回傳的圖片(主要是 playwright 截圖)— 存到 uploads 目錄,
        // 在對話裡插一條 markdown 圖訊息,讓使用者直接看得到。
        try {
          const { base64, mediaType } = evt.payload;
          const ext = (mediaType || "image/png").split("/")[1] || "png";
          const ts = Date.now();
          const fname = `agent-${s.id.slice(0, 8)}-${ts}.${ext}`;
          const filepath = path.join(UPLOAD_DIR, fname);
          fs.writeFileSync(filepath, Buffer.from(base64, "base64"));
          const url = `/api/uploads/${fname}`;
          const md = `![agent screenshot](${url})`;
          appendMessage(s.id, { role: "assistant", content: md, ts: Date.now() });
        } catch (e: any) {
          console.warn(`[agentManager] failed to save tool_image:`, e.message);
        }
      } else if (evt.type === "rate_limit") {
        // CLI 每回合都會吐 rate_limit_event（allowed 也吐）。用量交給 usageGuard 判斷要不要暫停
        //（5h ≥ 門檻或已撞額度 → 暫停到刷新）；只有真的 rejected 才額外觸發短退避。
        // 互動聊天不經過限流器、不受影響。
        if (usageTracker.recordRateLimit(evt.payload)) noteRateLimited();
      } else if (evt.type === "tool_call" || evt.type === "tool_result") {
        const wsId = (s as any).workspaceId as string | undefined;
        const row = recordToolActivity({ id: s.id, agentId: s.agentId, workspaceId: wsId || "" }, evt);
        if (row) {
          this.io?.emit("activity:event", row);
          // 進度心跳：tool_call 發生時廣播 delegation:progress，
          // 讓前端能即時更新在途 execute 派工的進度（不需輪詢）。
          // 前端依 subSessionId 比對自身持有的 delegation list 來決定是否更新。
          if (evt.type === "tool_call" && this.io) {
            try {
              const prog = getDelegationProgress(s.id);
              this.io.emit("delegation:progress", { subSessionId: s.id, ...prog });
            } catch { /* 不阻斷主流程 */ }
          }
        }
      }
    });
  }
}

export const agentManager = new AgentManager();
