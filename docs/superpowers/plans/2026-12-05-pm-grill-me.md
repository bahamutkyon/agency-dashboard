# PM 按需 grill-me 實作計畫

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development 或 superpowers:executing-plans 逐任務實作。步驟用 `- [ ]` 追蹤。

**目標：** PM 能在使用者要求時載入 grill-me 逐題釐清，遇高風險事附「先釐清」提議卡（同時先做便宜準備），其餘照常直接做。

**架構：** 新 bundled skill `skills/grill-me/`（方法論，按需載入）＋ PM 系統提示新增獨立段 `buildGrillGuide()`（派工手冊已 3,494 字貼近 3,500 上限，比照 `buildHandoffGuide` 另計）＋ 前端解析 `=== GRILL OFFER ===` 成卡片（兩鈕）與 Composer「🔥 先拷問」開關。

**技術棧：** Node/TypeScript、Express、vitest；React/Vite、@testing-library/react。

規格：`docs/superpowers/specs/2026-12-05-pm-grill-me-design.md`

---

## 檔案結構

| 檔案 | 動作 | 職責 |
|---|---|---|
| `skills/grill-me/SKILL.md` | 建立 | grill 方法論（中文） |
| `capabilities.manifest.json` | 修改 | 登記 grill-me bundled skill |
| `server/src/grillSkill.test.ts` | 建立 | manifest 登記＋SKILL.md 存在與 description 窄化 |
| `server/src/routes/sessions.ts` | 修改 | 第 0 步第 4 點改指向新段；新增 `buildGrillGuide()` 並接在 seed |
| `server/src/dispatchGuide.test.ts` | 修改 | 守護 grill 段內容與 guide 長度 |
| `client/src/lib/grillOffer.ts` | 建立 | 解析／移除提議標記、常數文字、加前綴 |
| `client/src/lib/grillOffer.test.ts` | 建立 | 純函式測試 |
| `client/src/components/GrillOfferCard.tsx` | 建立 | 提議卡 UI |
| `client/src/components/MessageList.tsx` | 修改 | 隱藏標記原文、渲染卡片、`onQuickReply` |
| `client/src/components/MessageList.test.tsx` | 修改 | 卡片行為測試 |
| `client/src/components/Composer.tsx` | 修改 | 「🔥 先拷問」開關（選用 props） |
| `client/src/components/Composer.test.tsx` | 修改 | 開關測試 |
| `client/src/components/ChatWindow.tsx` | 修改 | 只在 PM 對話接上開關與快速回覆 |

---

### 任務 1：grill-me skill＋manifest

**檔案：** 建立 `skills/grill-me/SKILL.md`、`server/src/grillSkill.test.ts`；修改 `capabilities.manifest.json`

- [ ] **步驟 1：寫失敗測試** `server/src/grillSkill.test.ts`

```ts
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("grill-me bundled skill", () => {
  it("manifest 登記為 bundled、protected", () => {
    const m = JSON.parse(fs.readFileSync(path.join(root, "capabilities.manifest.json"), "utf8"));
    const e = m.skills.required.find((s: { name: string }) => s.name === "grill-me");
    expect(e).toMatchObject({ from: "agency-dashboard", protected: true, bundled: "skills/grill-me/" });
  });

  it("SKILL.md 存在，name 正確，description 寫明只在使用者要求時用", () => {
    const md = fs.readFileSync(path.join(root, "skills", "grill-me", "SKILL.md"), "utf8");
    expect(md).toMatch(/^---\r?\nname: grill-me\r?\n/);
    const desc = md.match(/\ndescription: (.+)\r?\n/)![1];
    expect(desc).toContain("明確要求");
    expect(desc).toContain("不要");
  });

  it("方法論要點都在：一次一題、我的建議、確認清單、夠了就收、無人值守不用", () => {
    const md = fs.readFileSync(path.join(root, "skills", "grill-me", "SKILL.md"), "utf8");
    for (const k of ["一次一題", "我的建議", "✅ 確認清單", "夠了", "照你建議", "無人值守"]) expect(md).toContain(k);
  });
});
```

（manifest 的 skills 陣列鍵名以實際檔案為準：先 `node -e "console.log(Object.keys(require('./capabilities.manifest.json').skills))"` 確認，若不是 `required` 就改測試裡的鍵名。）

- [ ] **步驟 2：** `cd server && npx vitest run src/grillSkill.test.ts` → 預期 FAIL（找不到 grill-me）
- [ ] **步驟 3：建立 `skills/grill-me/SKILL.md`**（內容見本計畫附錄 A）並在 manifest `zh-subtitle-workflow` 那行後加：
  `{ "name": "grill-me", "from": "agency-dashboard", "protected": true, "bundled": "skills/grill-me/" },`
- [ ] **步驟 4：** 同上指令 → PASS
- [ ] **步驟 5：** commit `feat(skill): grill-me 按需釐清 skill（bundled）`

### 任務 2：PM 系統提示「🔍 先釐清」段

**檔案：** 修改 `server/src/routes/sessions.ts`（`buildDispatchGuide` 第 0 步第 4 點、新增 `buildGrillGuide`、seed 組裝 `${dispatchGuide}${buildHandoffGuide()}`）、`server/src/dispatchGuide.test.ts`

- [ ] **步驟 1：在 `dispatchGuide.test.ts` 末尾加失敗測試**

```ts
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
    const guide = extractGuide();
    expect(guide).toContain("🔍 先釐清");
    expect(guide).not.toContain("才逐題追問");
  });
});
```

- [ ] **步驟 2：** `cd server && npx vitest run src/dispatchGuide.test.ts` → 預期新 4 項 FAIL
- [ ] **步驟 3：實作**
  - 把 `4. 使用者說「grill me」「先問清楚」才逐題追問，問完給「✅ 確認清單」等 OK 才派工。` 改成 `4. 要不要先釐清（grill），照下方「🔍 先釐清」段。`
  - seed 組裝改 `${dispatchGuide}${buildHandoffGuide()}${buildGrillGuide()}`
  - 在 `buildHandoffGuide` 後新增：

```ts
/**
 * PM 手冊的「先釐清」段：使用者要求 → 載入 grill-me skill；高風險 → 附 GRILL OFFER 提議卡（前端 grillOffer.ts 解析）。
 * 獨立於 buildDispatchGuide（該段有 3,500 字瘦身守護），比照交接段另計。
 */
function buildGrillGuide(): string {
  return `
## 🔍 先釐清（grill）
- 使用者要求先釐清（說 grill me、先釐清，或訊息開頭是「🔥 先釐清」）→ 載入 grill-me skill，照它一次一題問，問完列確認清單、等 OK 才派工。
- 高風險的事（新專案或新方向、要花錢、對外、做了收不回、規劃或策略）→ 回覆最後附：
=== GRILL OFFER ===
理由：<一句話：為什麼值得先釐清>
=== END GRILL OFFER ===
  同時只先派便宜、做錯不浪費的準備（查資料、盤點現況、找案例）；花錢、對外、大量產出的部分等使用者回覆。使用者回「照假設直接做」就照你的假設推進。
- 小事、接續中的步驟、使用者已經講清楚的事 → 不附。
- 無人值守（排程、自走、背景）→ 不附，也不載入 grill-me。
`;
}
```

- [ ] **步驟 4：** 同上指令 → 全 PASS（含原長度守護 < 3,500）
- [ ] **步驟 5：** commit `feat(pm): 先釐清段——要求才 grill、高風險附提議卡`

### 任務 3：前端解析 `grillOffer.ts`

**檔案：** 建立 `client/src/lib/grillOffer.ts`、`client/src/lib/grillOffer.test.ts`

- [ ] **步驟 1：失敗測試**

```ts
import { describe, it, expect } from "vitest";
import { parseGrillOffer, stripGrillOffers, withGrillRequest, GRILL_REQUEST_PREFIX } from "./grillOffer";

const block = (r: string) => `=== GRILL OFFER ===\n${r}\n=== END GRILL OFFER ===`;

describe("grillOffer", () => {
  it("解析理由（去掉「理由：」前綴）", () => {
    expect(parseGrillOffer(`先查資料。\n\n${block("理由：新頻道方向未定")}`)?.reason).toBe("新頻道方向未定");
  });
  it("沒有標記回 null", () => {
    expect(parseGrillOffer("一般回覆")).toBeNull();
  });
  it("缺 END 不算、原文保留", () => {
    const c = "=== GRILL OFFER ===\n理由：x";
    expect(parseGrillOffer(c)).toBeNull();
    expect(stripGrillOffers(c)).toBe(c);
  });
  it("理由空白不算、原文保留", () => {
    const c = block("理由：  ");
    expect(parseGrillOffer(c)).toBeNull();
    expect(stripGrillOffers(c)).toBe(c);
  });
  it("多個標記取最後一個有效的", () => {
    expect(parseGrillOffer(`${block("理由：A")}\n${block("理由：B")}`)?.reason).toBe("B");
  });
  it("移除有效標記、保留其他內容；容忍 CRLF", () => {
    expect(stripGrillOffers(`前文\r\n=== GRILL OFFER ===\r\n理由：x\r\n=== END GRILL OFFER ===`)).toBe("前文");
  });
  it("withGrillRequest 加前綴一行", () => {
    expect(withGrillRequest("規劃新頻道")).toBe(`${GRILL_REQUEST_PREFIX}\n規劃新頻道`);
  });
});
```

- [ ] **步驟 2：** `cd client && npx vitest run src/lib/grillOffer.test.ts` → FAIL（模組不存在）
- [ ] **步驟 3：實作**

```ts
/** PM「先釐清」提議標記（server routes/sessions.ts buildGrillGuide 定義格式）。 */
export const GRILL_REQUEST_PREFIX = "🔥 先釐清（grill me）";
export const GRILL_PROCEED_TEXT = "照假設直接做";

const OFFER_RE = /=== GRILL OFFER ===[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*=== END GRILL OFFER ===/g;

export interface GrillOffer { reason: string }

function reasonOf(body: string): string {
  return body.trim().replace(/^理由[:：]\s*/, "").trim();
}

/** 取最後一個理由非空的提議；格式錯誤（缺 END、理由空白）回 null。 */
export function parseGrillOffer(content: string): GrillOffer | null {
  let last: GrillOffer | null = null;
  for (const m of content.matchAll(OFFER_RE)) {
    const reason = reasonOf(m[1]);
    if (reason) last = { reason };
  }
  return last;
}

/** 移除有效提議標記（無效的保留原文，不吞內容）。 */
export function stripGrillOffers(content: string): string {
  const out = content.replace(OFFER_RE, (whole, body: string) => (reasonOf(body) ? "" : whole));
  return out === content ? content : out.trim();
}

export function withGrillRequest(text: string): string {
  return `${GRILL_REQUEST_PREFIX}\n${text}`;
}
```

- [ ] **步驟 4：** 同上 → PASS
- [ ] **步驟 5：** commit `feat(client): 解析 PM 先釐清提議標記`

### 任務 4：提議卡＋MessageList

**檔案：** 建立 `client/src/components/GrillOfferCard.tsx`；修改 `MessageList.tsx`、`MessageList.test.tsx`

- [ ] **步驟 1：在 `MessageList.test.tsx` 的 describe 內加失敗測試**

```tsx
  const offer = "先幫你查資料。\n\n=== GRILL OFFER ===\n理由：新頻道方向未定\n=== END GRILL OFFER ===";

  it("提議標記顯示成卡片、原文隱藏", () => {
    render(<MessageList {...baseProps()} onQuickReply={vi.fn()} messages={[msg("user", "規劃新頻道"), msg("assistant", offer)]} />);
    expect(screen.getByText(/新頻道方向未定/)).toBeInTheDocument();
    expect(screen.queryByText(/=== GRILL OFFER ===/)).not.toBeInTheDocument();
    expect(screen.getByText(/先幫你查資料/)).toBeInTheDocument();
  });

  it("按「先釐清」「照假設直接做」送出對應文字", () => {
    const onQuickReply = vi.fn();
    render(<MessageList {...baseProps()} onQuickReply={onQuickReply} messages={[msg("user", "x"), msg("assistant", offer)]} />);
    fireEvent.click(screen.getByRole("button", { name: "先釐清" }));
    fireEvent.click(screen.getByRole("button", { name: "照假設直接做" }));
    expect(onQuickReply).toHaveBeenNthCalledWith(1, "🔥 先釐清（grill me）");
    expect(onQuickReply).toHaveBeenNthCalledWith(2, "照假設直接做");
  });

  it("之後已有使用者訊息 → 按鈕停用", () => {
    render(<MessageList {...baseProps()} onQuickReply={vi.fn()} messages={[msg("assistant", offer), msg("user", "我自己回了")]} />);
    expect(screen.getByRole("button", { name: "先釐清" })).toBeDisabled();
  });

  it("沒給 onQuickReply（非 PM 對話）→ 按鈕停用", () => {
    render(<MessageList {...baseProps()} messages={[msg("assistant", offer)]} />);
    expect(screen.getByRole("button", { name: "照假設直接做" })).toBeDisabled();
  });
```

- [ ] **步驟 2：** `cd client && npx vitest run src/components/MessageList.test.tsx` → 新 4 項 FAIL
- [ ] **步驟 3：實作**
  - `GrillOfferCard.tsx`：

```tsx
import { GRILL_PROCEED_TEXT, GRILL_REQUEST_PREFIX } from "../lib/grillOffer";

/** PM「先釐清」提議卡：兩鈕；active=false（已回覆過或非 PM 對話）時停用。 */
export function GrillOfferCard({ reason, active, onPick }: { reason: string; active: boolean; onPick: (text: string) => void }) {
  const btn = "px-3 py-1 rounded text-xs disabled:opacity-40 disabled:cursor-not-allowed";
  return (
    <div className="mt-2 rounded-lg border border-amber-700/40 bg-amber-950/20 px-3 py-2 text-xs">
      <div className="text-amber-300 mb-2">🔍 建議先釐清：{reason}</div>
      <div className="flex gap-2">
        <button disabled={!active} onClick={() => onPick(GRILL_REQUEST_PREFIX)} className={`${btn} bg-amber-600 hover:bg-amber-500 text-white`}>先釐清</button>
        <button disabled={!active} onClick={() => onPick(GRILL_PROCEED_TEXT)} className={`${btn} bg-zinc-800 hover:bg-zinc-700 text-zinc-200`}>照假設直接做</button>
      </div>
    </div>
  );
}
```

  - `MessageList.tsx`：`MessageListProps` 加 `onQuickReply?: (text: string) => void;`（解構時取出）；map 之前算 `const lastUserIdx = messages.map((x) => x.role).lastIndexOf("user");`；在 ACTION 清除那行後加
    `const grill = m.role === "assistant" && !m.partial ? parseGrillOffer(m.content) : null;`
    `if (m.role === "assistant") cleanContent = stripGrillOffers(cleanContent);`
    在 `{fork && (<ForkBanner …/>)}` 後加
    `{grill && <GrillOfferCard reason={grill.reason} active={!!onQuickReply && i > lastUserIdx} onPick={(t) => onQuickReply?.(t)} />}`
    並 import `parseGrillOffer, stripGrillOffers` 與 `GrillOfferCard`。
- [ ] **步驟 4：** 同上 → PASS
- [ ] **步驟 5：** commit `feat(client): PM 先釐清提議卡`

### 任務 5：Composer「🔥 先拷問」＋ChatWindow 接線

**檔案：** 修改 `Composer.tsx`、`Composer.test.tsx`、`ChatWindow.tsx`

- [ ] **步驟 1：Composer 失敗測試**

```tsx
  it("沒給 onToggleGrill 時不顯示先拷問鈕", () => {
    render(<Composer {...baseProps()} />);
    expect(screen.queryByRole("button", { name: /先拷問/ })).not.toBeInTheDocument();
  });

  it("先拷問鈕切換、反映開啟狀態", () => {
    const onToggleGrill = vi.fn();
    const { rerender } = render(<Composer {...baseProps({ onToggleGrill, grillNext: false })} />);
    const b = screen.getByRole("button", { name: /先拷問/ });
    expect(b).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(b);
    expect(onToggleGrill).toHaveBeenCalledOnce();
    rerender(<Composer {...baseProps({ onToggleGrill, grillNext: true })} />);
    expect(screen.getByRole("button", { name: /先拷問/ })).toHaveAttribute("aria-pressed", "true");
  });
```

- [ ] **步驟 2：** `cd client && npx vitest run src/components/Composer.test.tsx` → FAIL
- [ ] **步驟 3：實作**
  - `ComposerProps` 加 `grillNext?: boolean; onToggleGrill?: () => void;`（解構取出）；在「📎 筆記」按鈕前加：

```tsx
          {onToggleGrill && (
            <button
              onClick={onToggleGrill}
              aria-pressed={!!grillNext}
              className={`px-3 py-1 rounded text-xs ${grillNext ? "bg-amber-600 text-white" : "bg-zinc-800 hover:bg-zinc-700 text-zinc-300"}`}
              title="下一則訊息請專案經理先一題一題問清楚再做（送出後自動關閉）"
            >
              🔥 先拷問
            </button>
          )}
```

  - `ChatWindow.tsx`：
    - `const [grillNext, setGrillNext] = useState(false);`
    - `send()` 改：`sendText(grillNext ? withGrillRequest(text) : text); setInput(""); setGrillNext(false);`
    - `<MessageList … onQuickReply={agentId === "agents-orchestrator" ? (t) => sendText(t) : undefined} />`
    - `<Composer … grillNext={grillNext} onToggleGrill={agentId === "agents-orchestrator" ? () => setGrillNext((v) => !v) : undefined} />`
    - import `withGrillRequest`
- [ ] **步驟 4：** 同上 → PASS；`cd client && npx tsc -b` 零錯誤
- [ ] **步驟 5：** commit `feat(client): 先拷問開關與提議卡快速回覆（僅 PM 對話）`

### 任務 6：全套測試＋突變驗證

- [ ] `cd server && npm test`（tsc＋vitest）全綠
- [ ] `cd client && npm test` 全綠、`npx tsc -b` 零錯誤
- [ ] 突變（每項改完跑對應測試要轉紅，再還原）：
  1. `grillOffer.ts` 的 `if (reason)` 改成 `if (true)` → 「理由空白」測試紅
  2. `MessageList` 的 `i > lastUserIdx` 改成 `true` → 「之後已有使用者訊息」測試紅
  3. `buildGrillGuide` 拿掉「無人值守」那行 → 守護測試紅
  4. ChatWindow `setGrillNext(false)` 移除 → 無單元測試覆蓋，改由實機驗證確認（記錄於回報）

### 任務 7：合併與實機驗證

- [ ] 確認常駐 dashboard 無進行中回合：`GET http://localhost:5191/api/system/limiter` 的 running／queued 為 0
- [ ] 主工作區 merge `feat/grill-me`（主工作區有未 commit 的 local-video-gen／manifest 變更：merge 前先確認 manifest 無衝突，必要時手動合併 grill-me 那行）
- [ ] `node scripts/setup-full.mjs` 或手動複製 `skills/grill-me` 到 `~/.claude/skills/grill-me`
- [ ] 實機三案（Playwright 或使用者操作）：高風險→提議卡且查資料派工先送出；小事→無卡；🔥 先拷問→逐題問＋確認清單
- [ ] push 與否先問使用者

---

## 附錄 A：`skills/grill-me/SKILL.md`

```markdown
---
name: grill-me
description: 開工前逐題釐清——只在使用者明確要求時使用（說「grill me」「先釐清」「先問清楚」、訊息開頭是「🔥 先釐清」、或按了先拷問／先釐清）。一般任務不要使用，照預設直接做；排程、自走、背景等無人值守流程絕不使用。
---

# grill-me：開工前把事情問清楚

使用者要你先釐清再做。目標是用最少的題目，把「做錯方向」的風險消掉，然後交出一份雙方都同意的確認清單。

## 規則

1. **一次一題**。不要一次丟一串問題。
2. 每題附選項（A/B/C）和 **我的建議**（你會怎麼選、為什麼）。使用者回一個字母就能往下走。
3. **能查的自己查**：檔案、專案記憶、既有對話、網路查得到的事實，不拿來問使用者；查到的結果寫進題目當背景。
4. **照決策順序問**：先目標與驗收（做到什麼算成功）→ 範圍（做什麼、不做什麼）→ 限制（預算、期限、品牌或法規）→ 做法。前面的答案會讓後面某些題目不必問，就跳過。
5. 只問會改變做法的事；答案不影響怎麼做的題目不要問。
6. 使用者說「夠了」「直接做」→ 立刻停，剩下的照你的建議補上。使用者回「照你建議」→ 這一題和剩下的題目全部採用你的建議。

## 每題格式

**問題 N／約 M 題：** <具體、好回答的問題>
- A. …
- B. …
- C. …
**我的建議：** <選哪個＋一句理由>

## 收尾：✅ 確認清單

問完（或使用者喊停）輸出：

**✅ 確認清單**
- 目標：
- 驗收標準：
- 範圍（做／不做）：
- 預算與期限：
- 已排除的選項：
- 仍是假設的部分：

最後一句問「這樣 OK 就開工？」。使用者 OK 後才派工，並把整份確認清單寫進 DISPATCH 的 context，讓同事看得到。

## 不要

- 不要在無人值守（排程、自走、背景）時使用。
- 不要問查得到的事、不要重問使用者講過的事。
- 不要在使用者喊停後繼續追問。
```
