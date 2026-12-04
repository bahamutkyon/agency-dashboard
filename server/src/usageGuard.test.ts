/**
 * usageGuard：額度快滿／撞額度 → 暫停背景工作，刷新後依序呼叫接續動作。
 * 見 docs/superpowers/specs/2026-12-04-usage-pause-resume.md
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  observeRateLimit, noteUsageLimitHit, isUsagePaused, usagePauseUntil, whenUsageResumes,
  usageGuardStats, restoreUsagePause, effectiveRateLimitState, RESUME_GRACE_MS, FALLBACK_PAUSE_MS,
  __resetUsageGuardForTest, __setUsageGuardNotifierForTest,
} from "./usageGuard.js";

const NOW = Date.UTC(2026, 11, 4, 2, 0, 0); // 固定時鐘
const sec = (ms: number) => Math.floor(ms / 1000);

function info(five: { u: number; r?: number; s?: string }, seven?: { u: number; r?: number; s?: string }, top = "allowed") {
  const fiveReset = five.r ?? sec(NOW + 3 * 3600_000);
  return {
    status: top, resetsAt: fiveReset, rateLimitType: "five_hour",
    unifiedWindows: {
      five_hour: { utilization: five.u, resetsAt: fiveReset, status: five.s ?? "allowed" },
      ...(seven ? { seven_day: { utilization: seven.u, resetsAt: seven.r ?? sec(NOW + 5 * 86400_000), status: seven.s ?? "allowed" } } : {}),
    },
  };
}

let notes: Array<{ kind: string; title: string }>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  delete process.env.AGENCY_USAGE_PAUSE_AT;
  __resetUsageGuardForTest();
  notes = [];
  __setUsageGuardNotifierForTest(async (e) => { notes.push({ kind: e.kind, title: e.title }); return true; });
});
afterEach(() => { vi.useRealTimers(); });

describe("observeRateLimit", () => {
  it("低於門檻、allowed → 不暫停、不通知", () => {
    observeRateLimit(info({ u: 0.5 }, { u: 0.3 }));
    expect(isUsagePaused()).toBe(false);
    expect(notes).toEqual([]);
  });

  it("5h ≥ 90% → 暫停到 5h 刷新 + 寬限，並推一次通知", () => {
    const reset = sec(NOW + 3600_000);
    observeRateLimit(info({ u: 0.91, r: reset }));
    expect(isUsagePaused()).toBe(true);
    expect(usagePauseUntil()).toBe(reset * 1000 + RESUME_GRACE_MS);
    observeRateLimit(info({ u: 0.93, r: reset })); // 同一段暫停不重複通知
    expect(notes.filter(n => n.kind === "額度暫停")).toHaveLength(1);
  });

  it("門檻可用 env 調整", () => {
    process.env.AGENCY_USAGE_PAUSE_AT = "0.8";
    observeRateLimit(info({ u: 0.82 }));
    expect(isUsagePaused()).toBe(true);
  });

  it("頂層 rejected（即使 utilization 缺）→ 暫停到 5h 刷新", () => {
    const reset = sec(NOW + 7200_000);
    observeRateLimit({ status: "rejected", resetsAt: reset, rateLimitType: "five_hour" });
    expect(usagePauseUntil()).toBe(reset * 1000 + RESUME_GRACE_MS);
  });

  it("7 天 ≥ 門檻 → 只通知一次、不暫停", () => {
    observeRateLimit(info({ u: 0.2 }, { u: 0.95 }));
    observeRateLimit(info({ u: 0.2 }, { u: 0.96 }));
    expect(isUsagePaused()).toBe(false);
    expect(notes.filter(n => n.kind === "額度提醒")).toHaveLength(1);
  });

  it("7 天 rejected → 暫停到 7 天刷新", () => {
    const r7 = sec(NOW + 2 * 86400_000);
    observeRateLimit(info({ u: 0.2 }, { u: 1, r: r7, s: "rejected" }, "rejected"));
    expect(usagePauseUntil()).toBe(r7 * 1000 + RESUME_GRACE_MS);
  });

  it("只往後延、不縮短", () => {
    const far = sec(NOW + 4 * 3600_000);
    observeRateLimit(info({ u: 0.95, r: far }));
    observeRateLimit(info({ u: 0.95, r: sec(NOW + 3600_000) }));
    expect(usagePauseUntil()).toBe(far * 1000 + RESUME_GRACE_MS);
  });

  it("壞資料不丟錯", () => {
    expect(() => observeRateLimit(undefined)).not.toThrow();
    expect(() => observeRateLimit({ unifiedWindows: { five_hour: { utilization: "x" } } })).not.toThrow();
    expect(isUsagePaused()).toBe(false);
  });
});

describe("noteUsageLimitHit（從回覆文字偵測到額度通知）", () => {
  it("沒有已知暫停 → 保底暫停 30 分鐘", () => {
    noteUsageLimitHit();
    expect(usagePauseUntil()).toBe(NOW + FALLBACK_PAUSE_MS);
  });
  it("已有暫停（即使比 30 分鐘短）→ 沿用精確的刷新時間，不延長", () => {
    const reset = sec(NOW + 5 * 60_000);
    observeRateLimit(info({ u: 1, r: reset, s: "rejected" }, undefined, "rejected"));
    noteUsageLimitHit();
    expect(usagePauseUntil()).toBe(reset * 1000 + RESUME_GRACE_MS);
  });
  it("已有較晚的暫停 → 不縮短", () => {
    const reset = sec(NOW + 3 * 3600_000);
    observeRateLimit(info({ u: 0.99, r: reset }));
    noteUsageLimitHit();
    expect(usagePauseUntil()).toBe(reset * 1000 + RESUME_GRACE_MS);
  });
});

describe("whenUsageResumes", () => {
  it("沒在暫停 → 下一個 microtask 就呼叫", async () => {
    const cb = vi.fn();
    whenUsageResumes(cb);
    expect(cb).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("暫停中 → 到期才依序呼叫，並推恢復通知；一個丟錯不影響其他", async () => {
    observeRateLimit(info({ u: 0.95, r: sec(NOW + 3600_000) }));
    const order: number[] = [];
    whenUsageResumes(() => { order.push(1); throw new Error("boom"); });
    whenUsageResumes(() => order.push(2));
    vi.advanceTimersByTime(3600_000);
    expect(order).toEqual([]); // 寬限期還沒過
    vi.advanceTimersByTime(RESUME_GRACE_MS + 10);
    expect(order).toEqual([1, 2]);
    expect(isUsagePaused()).toBe(false);
    expect(notes.some(n => n.kind === "額度恢復")).toBe(true);
  });

  it("等待期間被延長 → 延到新時間才呼叫", () => {
    observeRateLimit(info({ u: 0.95, r: sec(NOW + 3600_000) }));
    const cb = vi.fn();
    whenUsageResumes(cb);
    observeRateLimit(info({ u: 0.95, r: sec(NOW + 2 * 3600_000) }));
    vi.advanceTimersByTime(3600_000 + RESUME_GRACE_MS + 10);
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3600_000);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe("持久化輔助", () => {
  it("effectiveRateLimitState：任一視窗 rejected 就回 rejected＋該視窗刷新時間", () => {
    const r7 = sec(NOW + 86400_000);
    expect(effectiveRateLimitState(info({ u: 0.2 }, { u: 1, r: r7, s: "rejected" }))).toEqual({ status: "rejected", rateLimitType: "seven_day", resetsAt: r7 });
    const s = effectiveRateLimitState(info({ u: 0.2 }));
    expect(s.status).toBe("allowed");
    expect(s.rateLimitType).toBe("five_hour");
  });

  it("restoreUsagePause：只還原未到期的 rejected", () => {
    restoreUsagePause({ status: "allowed", resetsAt: sec(NOW + 3600_000) });
    expect(isUsagePaused()).toBe(false);
    restoreUsagePause({ status: "rejected", resetsAt: sec(NOW - 5 * 60_000) }); // 刷新＋寬限都已過
    expect(isUsagePaused()).toBe(false);
    restoreUsagePause({ status: "rejected", resetsAt: sec(NOW + 3600_000) });
    expect(isUsagePaused()).toBe(true);
  });
});

it("usageGuardStats 回報百分比與暫停狀態", () => {
  observeRateLimit(info({ u: 0.42 }, { u: 0.3 }));
  const st = usageGuardStats();
  expect(st.paused).toBe(false);
  expect(st.fiveHour?.utilization).toBe(0.42);
  expect(st.sevenDay?.utilization).toBe(0.3);
  expect(st.threshold).toBe(0.9);
});
