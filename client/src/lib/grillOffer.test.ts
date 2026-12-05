import { describe, it, expect } from "vitest";
import { parseGrillOffer, stripGrillOffers, withGrillRequest, GRILL_REQUEST_PREFIX } from "./grillOffer";

const block = (r: string) => `=== GRILL OFFER ===\n${r}\n=== END GRILL OFFER ===`;

describe("grillOffer", () => {
  it("解析理由（去掉「理由：」前綴）", () => {
    expect(parseGrillOffer(`先查資料。\n\n${block("理由：新頻道方向未定")}`)?.reason).toBe("新頻道方向未定");
  });

  it("沒有標記回 null、內容不變", () => {
    expect(parseGrillOffer("一般回覆")).toBeNull();
    expect(stripGrillOffers("一般回覆")).toBe("一般回覆");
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
    expect(stripGrillOffers("前文\r\n=== GRILL OFFER ===\r\n理由：x\r\n=== END GRILL OFFER ===")).toBe("前文");
  });

  it("withGrillRequest 加前綴一行", () => {
    expect(withGrillRequest("規劃新頻道")).toBe(`${GRILL_REQUEST_PREFIX}\n規劃新頻道`);
  });
});
