/**
 * 額度守門員：Claude 訂閱的 5 小時視窗快滿（預設 ≥90%）或已撞額度 → 暫停背景／自走工作，
 * 刷新後依序呼叫登記的接續動作（外包子對話「繼續」、自走 run resume…）。
 *
 * 資料來源：CLI 每回合吐的 rate_limit_event.rate_limit_info（agentManager 餵入）。
 * 使用者在 dashboard 的即時對話不經過這裡，不受影響。
 * 規格：docs/superpowers/specs/2026-12-04-usage-pause-resume.md
 */
import { notify as realNotify, type NotifyEvent } from "./notifier.js";

/** 刷新時間過後再多等一下才恢復（伺服器端時鐘誤差、刷新延遲）。 */
export const RESUME_GRACE_MS = 2 * 60_000;
/** 從回覆文字偵測到額度通知、卻沒有可用刷新時間時的保底暫停。 */
export const FALLBACK_PAUSE_MS = 30 * 60_000;
const DEFAULT_THRESHOLD = 0.9;

export interface UsageWindow { utilization?: number; resetsAt?: number; status?: string }

let notifyFn: (e: NotifyEvent) => Promise<boolean> = realNotify;
let pauseUntil = 0;
let pauseReason = "";
let pauseNotified = false;
let fiveHour: UsageWindow | null = null;
let sevenDay: UsageWindow | null = null;
let sevenDayWarnedFor = 0; // 已對哪個 7 天視窗（以 resetsAt 區分）推過提醒
let timer: ReturnType<typeof setTimeout> | null = null;
const resumeCallbacks: Array<() => void> = [];

function threshold(): number {
  const raw = Number(process.env.AGENCY_USAGE_PAUSE_AT);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : DEFAULT_THRESHOLD;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function readWindow(w: any): UsageWindow | null {
  if (!w || typeof w !== "object") return null;
  return { utilization: num(w.utilization), resetsAt: num(w.resetsAt), status: typeof w.status === "string" ? w.status : undefined };
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function safeNotify(e: NotifyEvent): void {
  try { void notifyFn(e).catch(() => {}); } catch { /* 通知失敗不影響主流程 */ }
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  const remain = pauseUntil - Date.now();
  timer = setTimeout(onTimer, Math.max(0, remain));
  (timer as any).unref?.();
}

function onTimer(): void {
  timer = null;
  if (Date.now() < pauseUntil) { schedule(); return; } // 等待期間被延長
  const wasNotified = pauseNotified;
  pauseUntil = 0;
  pauseReason = "";
  pauseNotified = false;
  if (wasNotified) safeNotify({ kind: "額度恢復", title: "Claude 額度已刷新，背景工作恢復", body: resumeCallbacks.length ? `接續 ${resumeCallbacks.length} 件中斷的工作` : undefined });
  flushCallbacks();
}

function flushCallbacks(): void {
  const cbs = resumeCallbacks.splice(0);
  for (const cb of cbs) {
    try { cb(); } catch (e: any) { console.warn("[usageGuard] 接續動作失敗:", e?.message || e); }
  }
}

/** 延長暫停（只往後延）。 */
function pauseTo(untilMs: number, reason: string): void {
  if (!(untilMs > Date.now())) return;
  if (untilMs <= pauseUntil) return;
  pauseUntil = untilMs;
  pauseReason = reason;
  schedule();
  if (!pauseNotified) {
    pauseNotified = true;
    safeNotify({ kind: "額度暫停", title: `${reason}，背景與自走工作暫停到 ${fmtTime(untilMs)}`, body: "你在 dashboard 直接送出的對話不受影響；刷新後會自動接續中斷的工作。" });
  }
}

/** 每回合餵入 rate_limit_event.rate_limit_info。 */
export function observeRateLimit(info: any): void {
  if (!info || typeof info !== "object") return;
  const uw = info.unifiedWindows && typeof info.unifiedWindows === "object" ? info.unifiedWindows : {};
  const f = readWindow(uw.five_hour);
  const s = readWindow(uw.seven_day);
  if (f) fiveHour = f;
  if (s) sevenDay = s;
  const th = threshold();
  const topRejected = info.status === "rejected";
  const topReset = num(info.resetsAt);

  // 7 天視窗
  if (s?.status === "rejected" && s.resetsAt) {
    pauseTo(s.resetsAt * 1000 + RESUME_GRACE_MS, "7 天額度已用完");
  } else if (s && (s.utilization ?? 0) >= th && s.resetsAt && sevenDayWarnedFor !== s.resetsAt) {
    sevenDayWarnedFor = s.resetsAt;
    safeNotify({ kind: "額度提醒", title: `7 天額度已用 ${Math.round((s.utilization ?? 0) * 100)}%`, body: `${fmtTime(s.resetsAt * 1000)} 刷新。只提醒、不會自動暫停。` });
  }

  // 5 小時視窗
  const fReset = f?.resetsAt ?? (info.rateLimitType === "five_hour" ? topReset : undefined);
  if ((f?.status === "rejected" || (topRejected && info.rateLimitType !== "seven_day")) && fReset) {
    pauseTo(fReset * 1000 + RESUME_GRACE_MS, "5 小時額度已用完");
  } else if (f && (f.utilization ?? 0) >= th && fReset) {
    pauseTo(fReset * 1000 + RESUME_GRACE_MS, `5 小時額度已用 ${Math.round((f.utilization ?? 0) * 100)}%`);
  } else if (topRejected && topReset && info.rateLimitType === "seven_day") {
    pauseTo(topReset * 1000 + RESUME_GRACE_MS, "7 天額度已用完");
  }
}

/** 從回覆文字看到額度通知（「You've hit your 5-hour limit」）：沒有已知暫停時保底暫停。 */
export function noteUsageLimitHit(): void {
  if (isUsagePaused()) return; // 已知刷新時間（來自 rate_limit_event）比保底準，不要蓋掉
  pauseTo(Date.now() + FALLBACK_PAUSE_MS, "撞到額度上限");
}

export function isUsagePaused(now = Date.now()): boolean {
  return pauseUntil > now;
}
export function usagePauseUntil(): number {
  return pauseUntil > Date.now() ? pauseUntil : 0;
}

/** 額度可用時呼叫 cb：沒在暫停就下一個 microtask 呼叫；暫停中就等刷新。 */
export function whenUsageResumes(cb: () => void): void {
  if (!isUsagePaused()) {
    queueMicrotask(() => { try { cb(); } catch (e: any) { console.warn("[usageGuard] 接續動作失敗:", e?.message || e); } });
    return;
  }
  resumeCallbacks.push(cb);
}

/** 存進 rate_limit_state 的「有效狀態」：任一視窗 rejected 就記它。 */
export function effectiveRateLimitState(info: any): { status: string; rateLimitType: string; resetsAt: number } {
  const uw = info?.unifiedWindows || {};
  const s = readWindow(uw.seven_day);
  const f = readWindow(uw.five_hour);
  if (s?.status === "rejected" && s.resetsAt) return { status: "rejected", rateLimitType: "seven_day", resetsAt: s.resetsAt };
  if (f?.status === "rejected" && f.resetsAt) return { status: "rejected", rateLimitType: "five_hour", resetsAt: f.resetsAt };
  return {
    status: String(info?.status || ""),
    rateLimitType: String(info?.rateLimitType || ""),
    resetsAt: Number(info?.resetsAt || 0),
  };
}

/** server 開機：最後記到的是 rejected 且還沒刷新 → 還原暫停。 */
export function restoreUsagePause(state: { status?: string; resetsAt?: number } | null | undefined): void {
  if (!state || state.status !== "rejected" || !state.resetsAt) return;
  pauseTo(state.resetsAt * 1000 + RESUME_GRACE_MS, "額度已用完（重啟前）");
}

export function usageGuardStats() {
  return {
    paused: isUsagePaused(),
    pauseUntil: usagePauseUntil(),
    reason: isUsagePaused() ? pauseReason : "",
    threshold: threshold(),
    waiting: resumeCallbacks.length,
    fiveHour,
    sevenDay,
  };
}

export function __setUsageGuardNotifierForTest(fn: (e: NotifyEvent) => Promise<boolean>): void { notifyFn = fn; }
export function __resetUsageGuardForTest(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  pauseUntil = 0; pauseReason = ""; pauseNotified = false;
  fiveHour = null; sevenDay = null; sevenDayWarnedFor = 0;
  resumeCallbacks.length = 0;
  notifyFn = realNotify;
}
