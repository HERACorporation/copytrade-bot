import type { Filters } from '../config.ts';
import { usd } from '../format.ts';
import type { DexTrader } from '../sources/dextrading.ts';
import { DAY_MS, clamp01 } from '../util.ts';
import type { WalletVerdict } from './walletScore.ts';

// A verdict that says "do not copy". "good pick" (the only wording seen in public examples) and unknown wording pass,
// because the numeric filters below already guard the decision.
export const NEGATIVE_VERDICT = /\b(avoid|skip|don'?t|do not|not (a |worth |recommended)|risky|dangerous|bad|poor|weak|suspicious|fake|bot|rug|scam|stay away)\b/i;
// "not a bot", "no rug risk" say the opposite of the warning word: they are taken out before the check.
const NEGATED_WARNING = /\b(?:not|no|isn'?t|never|without)\s+(?:an?\s+)?(?:bots?|rugs?|scams?|fake|risky|suspicious|dangerous|bad|poor|weak)\b/gi;

export function isNegativeVerdict(verdict: string): boolean {
  return NEGATIVE_VERDICT.test(verdict.replace(NEGATED_WARNING, ' '));
}

export function closedCoins(card: DexTrader): number | null {
  if (card.wins !== null && card.losses !== null) return card.wins + card.losses;
  return card.coinsTraded;
}

/** true when the card carries the numbers needed to judge a wallet (an unreadable card must never drop a wallet). */
export function hasMetrics(card: DexTrader): boolean {
  return card.winRatePct !== null && card.profitTakenUsd !== null;
}

/**
 * 0..100 from the fields a DexTrading card really has. A component the card does not report is left out and the
 * rest is rescaled, so a missing optional field neither helps nor hurts.
 */
export function scoreCard(c: DexTrader, now: number): number {
  const closed = closedCoins(c);
  const multiple = c.bestCoin?.multiple ?? null;
  const parts: Array<[number, number | null]> = [
    [30, c.winRatePct === null ? null : clamp01((c.winRatePct - 50) / 30)], // 50% -> 0 points, 80% -> full
    [20, c.profitTakenUsd === null ? null : clamp01(Math.log10(Math.max(c.profitTakenUsd, 1) / 1000) / 2)], // $1k -> 0, $100k -> full
    [15, c.allInUsd !== null && c.profitTakenUsd !== null && c.profitTakenUsd > 0 ? clamp01(c.allInUsd / c.profitTakenUsd) : null],
    [10, multiple === null ? null : clamp01(Math.log10(Math.max(multiple, 1)) / 1.3)], // catches big runners (20x -> full)
    [10, closed === null ? null : clamp01((closed - 5) / 30)],
    [5, c.medianHoldMin === null ? null : c.medianHoldMin >= 10 && c.medianHoldMin <= 1440 ? 1 : c.medianHoldMin >= 3 ? 0.5 : 0],
    [10, c.roiPct === null ? null : clamp01(c.roiPct / 100)],
    [5, c.lastTradeAt === null ? null : clamp01(1 - (now - c.lastTradeAt) / DAY_MS / 7)],
  ];
  let weight = 0;
  let earned = 0;
  for (const [w, value] of parts) {
    if (value === null) continue;
    weight += w;
    earned += w * value;
  }
  let score = weight > 0 ? (100 * earned) / weight : 0;
  score -= 10 * Math.min(2, c.cautions.length);
  const share = c.bestCoin?.sharePct ?? null;
  if (share !== null) score -= 15 * clamp01((share - 50) / 40); // one lucky coin is not skill
  return Math.round(Math.max(0, Math.min(100, score)) * 10) / 10;
}

/** Hard filters first (each failing one is a reason), then the overall score. */
export function judgeCard(c: DexTrader, f: Filters, now: number): WalletVerdict {
  const reasons: string[] = [];
  const closed = closedCoins(c);

  if (closed === null) reasons.push('report card has no trade counts');
  else {
    if (closed < f.DT_MIN_CLOSED) reasons.push(`only ${closed} closed coins < ${f.DT_MIN_CLOSED}`);
    if (f.MAX_CLOSED_TOKENS > 0 && closed > f.MAX_CLOSED_TOKENS) reasons.push(`${closed} closed coins looks like a bot`);
  }
  if (c.winRatePct === null) reasons.push('report card has no win rate');
  else if (c.winRatePct < f.MIN_WIN_RATE_PCT) reasons.push(`win rate ${c.winRatePct.toFixed(0)}% < ${f.MIN_WIN_RATE_PCT}%`);

  if (c.profitTakenUsd === null) reasons.push('report card has no profit');
  else {
    if (c.profitTakenUsd < f.MIN_REALIZED_PNL_USD) reasons.push(`profit taken ${usd(c.profitTakenUsd)} < ${usd(f.MIN_REALIZED_PNL_USD)}`);
    if (f.DT_MIN_ALLIN_RATIO > 0 && c.allInUsd !== null && c.profitTakenUsd > 0 && c.allInUsd < c.profitTakenUsd * f.DT_MIN_ALLIN_RATIO) {
      reasons.push(`profit with unsold coins ${usd(c.allInUsd)} is under ${(f.DT_MIN_ALLIN_RATIO * 100).toFixed(0)}% of the profit taken (bags)`);
    }
  }
  if (c.medianHoldMin !== null && c.medianHoldMin < f.MIN_MEDIAN_HOLD_MIN) reasons.push(`median hold ${c.medianHoldMin.toFixed(1)} min (too fast to copy)`);
  const share = c.bestCoin?.sharePct ?? null;
  if (share !== null && f.DT_MAX_BEST_COIN_SHARE_PCT > 0 && share > f.DT_MAX_BEST_COIN_SHARE_PCT) {
    reasons.push(`one coin gave ${share.toFixed(0)}% of the profit`);
  }
  if (c.cautions.length > f.DT_MAX_CAUTIONS) reasons.push(`${c.cautions.length} cautions: ${c.cautions.slice(0, 3).join('; ')}`);
  if (isNegativeVerdict(c.verdict)) reasons.push(`DexTrading verdict: ${c.verdict}`);
  if (c.roiPct !== null && c.roiPct < f.MIN_ROI_PCT) reasons.push(`ROI ${c.roiPct.toFixed(0)}% < ${f.MIN_ROI_PCT}%`);
  if (c.lastTradeAt !== null && f.MAX_INACTIVE_DAYS > 0) {
    const idle = (now - c.lastTradeAt) / DAY_MS;
    if (idle > f.MAX_INACTIVE_DAYS) reasons.push(`inactive for ${idle.toFixed(0)} days`);
  }

  const score = scoreCard(c, now);
  if (reasons.length === 0 && score < f.DT_MIN_SCORE) reasons.push(`score ${score} < ${f.DT_MIN_SCORE}`);
  return { ok: reasons.length === 0, score, reasons };
}
