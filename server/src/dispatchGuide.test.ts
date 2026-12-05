/**
 * dispatchGuide 守護測試 —— 文案瘦身後，必要段落必須仍存在。
 * dispatchGuide 是 routes/sessions.ts orchestrator route 內的本地模板字串（不 export），
 * 故直接讀原始碼斷言關鍵段落／限制常數，防止未來瘦身或重構誤刪。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "routes", "sessions.ts"), "utf8");

/** 抽出 buildDispatchGuide 函式內的模板字串內容（原始碼字面，含跳脫字元）。 */
function extractGuide(): string {
  // 重構後 dispatchGuide 由 buildDispatchGuide() 函式以 return ` ... ` 形式回傳。
  // 用正規表達式而非字面換行，以容納 CRLF / LF 差異。
  const m = src.match(/function buildDispatchGuide\(\)[^{]*\{[^`]*return `([\s\S]*?)\n`;/);
  expect(m).not.toBeNull();
  return m![1];
}

describe("dispatchGuide 必要段落守護（瘦身不可損語意）", () => {
  const guide = extractGuide();

  it("結構化契約欄位定義仍在：context / deliverable / accept", () => {
    expect(guide).toContain("context:");
    expect(guide).toContain("deliverable:");
    expect(guide).toContain("accept:");
    expect(guide).toContain("欄位規則");
  });

  it("DISPATCH 標記格式仍在", () => {
    expect(guide).toContain("=== DISPATCH ===");
    expect(guide).toContain("=== END DISPATCH ===");
    expect(guide).toContain("agentId:");
    expect(guide).toContain("mode: consult | execute");
  });

  it("consult vs execute vs workflow 判準仍在", () => {
    expect(guide).toContain("consult");
    expect(guide).toContain("execute");
    expect(guide).toContain("workflow");
    expect(guide).toContain("判準速記");
    // execute 的完成自驗證據區塊是驗收依據，不可刪
    expect(guide).toContain("完成自驗");
  });

  it("驗收退回流程仍在（收貨要驗收、退回重做）", () => {
    expect(guide).toContain("收貨要驗收");
    expect(guide).toContain("退回重做");
    expect(guide).toContain("誠實反映品質");
  });

  it("FOLLOWUP 成效回訪段仍在（格式＋上限 90）", () => {
    expect(guide).toContain("FOLLOWUP:");
    expect(guide).toContain("成效回訪");
    expect(guide).toContain("上限 90");
  });

  it("至少保留一個帶完整契約的完整範例", () => {
    // 範例需同時展示 task/context/deliverable/accept 四欄
    const exampleIdx = guide.indexOf("範例");
    expect(exampleIdx).toBeGreaterThan(-1);
    const example = guide.slice(exampleIdx);
    expect(example).toContain("task:");
    expect(example).toContain("context:");
    expect(example).toContain("deliverable:");
    expect(example).toContain("accept:");
  });

  it("workflow 段仍有最小 JSON 範例（含 steps 與 agentId）", () => {
    // 原始碼字面中反引號以 \` 跳脫，先還原再斷言 fence
    const unescaped = guide.replace(/\\`/g, "`");
    expect(unescaped).toContain("```workflow");
    expect(guide).toMatch(/"steps"/);
    expect(guide).toMatch(/"agentId"/);
  });

  it("瘦身守護：guide 長度不得再膨脹回 3,500 字以上", () => {
    // 瘦身後 ~2,900 字（原 ~4,100）。此上限防止未來慢慢長回去。
    expect(guide.length).toBeLessThan(3500);
  });
});

describe("GOAL_UPDATE 提示在 goalsBlock（動態注入）而非 guide", () => {
  it("goalsBlock 組裝碼仍含 GOAL_UPDATE 標記說明", () => {
    // GOAL_UPDATE 在 goalsBlock（有 active 目標才注入），確認瘦身沒誤刪。
    expect(src).toContain("GOAL_UPDATE:");
    expect(src).toContain("goalsBlock");
  });
});

describe("B4：PM 對話膨脹裁剪限制", () => {
  /** 只看 executeDispatch 函式本體——/batch/merge 的 25000 是另一功能，不在裁剪範圍。 */
  function extractExecuteDispatch(): string {
    const start = src.indexOf("export async function executeDispatch");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('sessionsRouter.post("/orchestrator/:sessionId/dispatch"', start);
    expect(end).toBeGreaterThan(start);
    return src.slice(start, end);
  }
  const fn = extractExecuteDispatch();

  // 2026-10 調整：B4 的「有總量上限」精神保留，但改成每位公平分配＋保頭尾（結論通常在最後），
  // 額度依 1M context 世代放寬（10K/3K → 30K/8K；EXEC_REPORT 6K → 16K）。數值本身由
  // sessions.feedbackBudget.test.ts 以 export 的常數驗證，這裡只守「沒有退回裸 slice」。
  it("consult feedback 仍有總量上限，且不再整包裸 slice（第 4 位之後的同事不會整段消失）", () => {
    expect(fn).toContain("consultBudgetPerAgent(consulted.length)");
    expect(fn).not.toContain("labelled.slice(0, 10000)");
    expect(fn).not.toContain("labelled.slice(0, 25000)");
  });

  it("consult 每位 agent 回覆保頭尾截斷＋導流提示（不再只留開頭）", () => {
    expect(fn).toContain("clipMiddle(raw, perAgent");
    expect(fn).not.toContain("raw.slice(0, 3000)");
  });

  it("EXEC_REPORT 用 trimReportKeepSelfCheck（保留【完成自驗】）並帶明確額度常數", () => {
    // R4：不再裸 slice，改抽 helper——長文保留頭部＋尾端【完成自驗】證據段。
    expect(fn).toContain("trimReportKeepSelfCheck(d.output, REPORT_LIMIT, REPORT_SELF_CHECK_MAX)");
    expect(fn).not.toContain("d.output.slice(0, 12000)");
    // helper 預設參數保留舊行為（6000/2000），正式呼叫端一律傳常數。
    expect(src).toContain("trimReportKeepSelfCheck(text: string, limit = 6000, selfCheckMax = 2000)");
  });

  it("截斷處導流到子對話的提示存在", () => {
    expect(fn).toContain("完整回覆見該同事的子對話");
  });
});

describe("目標導向：交給我辦（2026-11-19）", () => {
  const src2 = fs.readFileSync(path.join(here, "routes", "sessions.ts"), "utf8");
  const g = src2.match(/function buildDispatchGuide\(\)[^{]*\{[^`]*return `([\s\S]*?)\n`;/)![1];
  it("追問改成先做、必要才問、一次問完", () => {
    expect(g).not.toContain("一次只問一題");
    expect(g).toContain("一次問完");
    expect(g).toContain("預設");
  });
  it("內部派工不用等批准；對外要標 external", () => {
    expect(g).not.toContain("按批准卡即可");
    expect(g).toContain("external: true");
  });
  it("做到完才回報：不中途問要不要繼續，最後交成果報告", () => {
    expect(g).toContain("做到完才回報");
    expect(g).toContain("要不要繼續");
    expect(g).toContain("成果報告");
  });
});

describe("🔍 先釐清（grill）段", () => {
  const m = src.match(/function buildGrillGuide\(\)[^{]*\{[^`]*return `([\s\S]*?)\n`;/);
  const grill = m ? m[1] : "";

  it("buildGrillGuide 存在且接在 seed 組裝", () => {
    expect(m).not.toBeNull();
    expect(src).toContain("${buildHandoffGuide()}${buildGrillGuide()}");
  });

  it("要求時載入 grill-me；高風險附提議標記；先做便宜準備", () => {
    expect(grill).toContain("grill-me");
    expect(grill).toContain("=== GRILL OFFER ===");
    expect(grill).toContain("=== END GRILL OFFER ===");
    expect(grill).toContain("理由：");
    expect(grill).toContain("便宜");
    expect(grill).toContain("照假設直接做");
  });

  it("無人值守不提議", () => {
    expect(grill).toMatch(/無人值守[^\n]*不附/);
  });

  it("派工手冊第 0 步第 4 點改指向先釐清段，舊的逐題句子移除", () => {
    const guide = src.match(/function buildDispatchGuide\(\)[^{]*\{[^`]*return `([\s\S]*?)\n`;/)![1];
    expect(guide).toContain("🔍 先釐清");
    expect(guide).not.toContain("才逐題追問");
  });
});
