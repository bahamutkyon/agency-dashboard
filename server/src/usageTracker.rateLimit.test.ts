/**
 * usageTracker.recordRateLimit：存「有效狀態」、餵給 usageGuard、只有真的被拒才要求退避。
 * 起因：CLI 每回合都吐 rate_limit_event（allowed 也吐），舊接線無條件退避 60 秒。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const recorded: any[] = [];
vi.mock("./store.js", () => ({
  recordUsageTurn: vi.fn(),
  recordRateLimitState: (s: any) => recorded.push(s),
  getUsageSummary: vi.fn(),
}));
vi.mock("./claudeOneShot.js", () => ({ setOneShotUsageRecorder: vi.fn() }));

const { usageTracker } = await import("./usageTracker.js");
const g = await import("./usageGuard.js");

const sec = (ms: number) => Math.floor(ms / 1000);

beforeEach(() => {
  recorded.length = 0;
  g.__resetUsageGuardForTest();
  g.__setUsageGuardNotifierForTest(async () => true);
});

describe("recordRateLimit", () => {
  it("allowed、低用量 → 不要求退避、不暫停，仍記狀態", () => {
    const reset = sec(Date.now() + 3600_000);
    const backoff = usageTracker.recordRateLimit({ rate_limit_info: { status: "allowed", resetsAt: reset, rateLimitType: "five_hour",
      unifiedWindows: { five_hour: { utilization: 0.03, resetsAt: reset, status: "allowed" } } } });
    expect(backoff).toBe(false);
    expect(g.isUsagePaused()).toBe(false);
    expect(recorded[0]).toEqual({ status: "allowed", rateLimitType: "five_hour", resetsAt: reset });
  });

  it("5h 用到 95% → 餵進 usageGuard 而暫停（但不是 rejected，不要求退避）", () => {
    const reset = sec(Date.now() + 3600_000);
    const backoff = usageTracker.recordRateLimit({ rate_limit_info: { status: "allowed_warning", resetsAt: reset, rateLimitType: "five_hour",
      unifiedWindows: { five_hour: { utilization: 0.95, resetsAt: reset, status: "allowed_warning" } } } });
    expect(backoff).toBe(false);
    expect(g.isUsagePaused()).toBe(true);
  });

  it("rejected → 要求退避，存 rejected＋刷新時間", () => {
    const reset = sec(Date.now() + 3600_000);
    const backoff = usageTracker.recordRateLimit({ rate_limit_info: { status: "rejected", resetsAt: reset, rateLimitType: "five_hour",
      unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset, status: "rejected" } } } });
    expect(backoff).toBe(true);
    expect(recorded[0]).toEqual({ status: "rejected", rateLimitType: "five_hour", resetsAt: reset });
  });

  it("沒有 rate_limit_info → 什麼都不做", () => {
    expect(usageTracker.recordRateLimit({})).toBe(false);
    expect(recorded).toEqual([]);
  });
});
