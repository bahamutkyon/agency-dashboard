/**
 * 自走迴圈遇到 Claude 額度：暫停 run、不燒步數，刷新後自動接續（2026-12-04）。
 * 舊行為：額度通知被當成「沒有 ACTION」→ next_step 一直重送，把 20 步預算燒光。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { startRun, approvePlan, type AutonomyDeps } from "./autonomyRunner.js";
import { getRun, updateRunStatus } from "./store/autonomy.js";
import * as g from "./usageGuard.js";

const PLAN = "=== ACTION ===\nkind: plan\nsummary: 計畫\n=== END ACTION ===";
const DONE = "=== ACTION ===\nkind: goal_done\nsummary: 達標\n=== END ACTION ===";
const LIMIT = "You've hit your 5-hour limit · resets 2:40am (Asia/Taipei)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pauseFor(ms: number) {
  g.observeRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: (Date.now() - g.RESUME_GRACE_MS + ms) / 1000 });
}

function makeDeps(script: string[]) {
  const sent: string[] = [];
  const deps: AutonomyDeps = {
    sendTurn: async (_sid, prompt) => {
      sent.push(prompt);
      const out = script[sent.length - 1] ?? DONE;
      if (out === LIMIT) pauseFor(60); // 真實順序：回合中先到 rate_limit_event（rejected＋刷新時間），回覆才是額度通知
      return out;
    },
    runDispatch: async () => "",
    now: () => 1000,
    emit: () => {},
  };
  return { deps, sent };
}

beforeEach(() => {
  g.__resetUsageGuardForTest();
  g.__setUsageGuardNotifierForTest(async () => true);
});

describe("自走迴圈 × 額度", () => {
  it("回覆是額度通知 → run 暫停（不算步數），刷新後自動接續到完成", async () => {
    const { deps, sent } = makeDeps([PLAN, LIMIT, DONE]);
    const runId = await startRun("sessQuota1", "w1", "g", {}, deps);
    const stepsBefore = getRun(runId)!.stepCount;
    await approvePlan(runId);
    const paused = getRun(runId)!;
    expect(paused.status).toBe("paused");
    expect(paused.lastError).toContain("額度暫停");
    expect(paused.stepCount).toBe(stepsBefore);
    expect(sent).toHaveLength(2);

    await sleep(150); // 額度刷新 → 自動 resume
    const after = getRun(runId)!;
    expect(sent).toHaveLength(3);
    expect(after.status).toBe("done");
  });

  it("開下一步前額度已在暫停（例如 5h ≥ 90%）→ 不送出，直接暫停，刷新後接續", async () => {
    const { deps, sent } = makeDeps([PLAN, DONE]);
    const runId = await startRun("sessQuota2", "w1", "g", {}, deps);
    pauseFor(60);
    await approvePlan(runId);
    expect(getRun(runId)!.status).toBe("paused");
    expect(sent).toHaveLength(1); // 只有 plan，暫停期間沒有再打
    await sleep(150);
    expect(getRun(runId)!.status).toBe("done");
  });

  it("暫停期間使用者手動停止 → 刷新後不會自己復活", async () => {
    const { deps, sent } = makeDeps([PLAN, DONE]);
    const runId = await startRun("sessQuota3", "w1", "g", {}, deps);
    pauseFor(60);
    await approvePlan(runId);
    const { stopRun } = await import("./autonomyRunner.js");
    await stopRun(runId);
    await sleep(150);
    expect(getRun(runId)!.status).not.toBe("running");
    expect(sent).toHaveLength(1);
  });

  it("額度暫停後 run 又因別的原因暫停（last_error 不同）→ 刷新時不順手接回來", async () => {
    const { deps, sent } = makeDeps([PLAN, DONE]);
    const runId = await startRun("sessQuota4", "w1", "g", {}, deps);
    pauseFor(60);
    await approvePlan(runId);
    updateRunStatus(runId, "paused", "使用者手動暫停");
    await sleep(150);
    expect(getRun(runId)!.status).toBe("paused");
    expect(sent).toHaveLength(1);
  });
});
