import { GRILL_PROCEED_TEXT, GRILL_REQUEST_PREFIX } from "../lib/grillOffer";

/** PM「先釐清」提議卡：兩鈕；active=false（之後已回覆過、或非 PM 對話）時停用。 */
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
