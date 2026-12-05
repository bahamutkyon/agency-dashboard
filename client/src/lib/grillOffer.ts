/**
 * PM「先釐清」提議標記（格式定義在 server routes/sessions.ts 的 buildGrillGuide）：
 *   === GRILL OFFER ===
 *   理由：<一句話>
 *   === END GRILL OFFER ===
 */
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

/** 「🔥 先拷問」開關：在訊息前加一行先釐清要求。 */
export function withGrillRequest(text: string): string {
  return `${GRILL_REQUEST_PREFIX}\n${text}`;
}
