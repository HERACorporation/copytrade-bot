import { BURN_ADDRESSES } from '../chain/constants.ts';
import type { Filters } from '../config.ts';
import { pct, usd } from '../format.ts';
import type { Trader } from '../sources/mobula.ts';
import type { WalletMetrics } from '../types.ts';
import { DAY_MS, clamp01 } from '../util.ts';

export interface WalletVerdict {
  ok: boolean;
  score: number;
  reasons: string[];
}

/** 0..100. Rewards a high win rate, real profit, steady days, catching big runners, and recent activity. */
export function scoreWallet(m: WalletMetrics, now: number): number {
  let s = 0;
  s += 25 * clamp01((m.winRate - 0.5) / 0.3); // 50% -> 0 points, 80% -> 25
  s += 15 * clamp01(m.roi / 1.0); // +100% ROI = full marks
  s += 10 * clamp01(Math.log10(Math.max(m.realizedPnlUsd, 1) / 1000) / 2); // $1k -> 0, $100k -> 10
  s += 10 * clamp01((m.profitableDayRatio - 0.4) / 0.4);
  s += 10 * clamp01(m.winStreak / 10);
  s += 15 * clamp01(m.closedTokens > 0 ? m.bigWins / m.closedTokens / 0.3 : 0); // "sees the pump early"
  s += 5 * clamp01(m.activeDays / 30);
  const idleDays = m.lastTradeAt === null ? Number.POSITIVE_INFINITY : (now - m.lastTradeAt) / DAY_MS;
  s += 5 * clamp01(1 - idleDays / 7);
  if (m.medianHoldMin !== null) s += 5 * (m.medianHoldMin >= 10 && m.medianHoldMin <= 1440 ? 1 : m.medianHoldMin >= 3 ? 0.5 : 0);
  s -= 15 * clamp01((m.mevShare - 0.1) / 0.3);
  s -= 15 * clamp01((m.topWinShare - 0.6) / 0.4); // one lucky token is not skill
  return Math.round(Math.max(0, Math.min(100, s)) * 10) / 10;
}

/** Hard filters first (each failing one is a reason), then the overall score. */
export function judgeWallet(m: WalletMetrics, f: Filters, now: number): WalletVerdict {
  const reasons: string[] = [];
  const idleDays = m.lastTradeAt === null ? Number.POSITIVE_INFINITY : (now - m.lastTradeAt) / DAY_MS;

  if (m.walletAgeDays < f.MIN_WALLET_AGE_DAYS) reasons.push(`wallet age ${m.walletAgeDays.toFixed(0)}d < ${f.MIN_WALLET_AGE_DAYS}d`);
  if (m.closedTokens < f.MIN_CLOSED_TOKENS) reasons.push(`only ${m.closedTokens} closed tokens < ${f.MIN_CLOSED_TOKENS}`);
  if (f.MAX_CLOSED_TOKENS > 0 && m.closedTokens > f.MAX_CLOSED_TOKENS) reasons.push(`${m.closedTokens} closed tokens looks like a bot`);
  if (m.winRate * 100 < f.MIN_WIN_RATE_PCT) reasons.push(`win rate ${(m.winRate * 100).toFixed(0)}% < ${f.MIN_WIN_RATE_PCT}%`);
  if (m.realizedPnlUsd < f.MIN_REALIZED_PNL_USD) reasons.push(`realised PnL ${usd(m.realizedPnlUsd)} < ${usd(f.MIN_REALIZED_PNL_USD)}`);
  if (m.roi * 100 < f.MIN_ROI_PCT) reasons.push(`ROI ${pct(m.roi * 100)} < ${f.MIN_ROI_PCT}%`);
  if (m.activeDays < f.MIN_ACTIVE_DAYS) reasons.push(`${m.activeDays} active days < ${f.MIN_ACTIVE_DAYS}`);
  if (m.profitableDayRatio * 100 < f.MIN_PROFITABLE_DAY_PCT) reasons.push(`profitable days ${(m.profitableDayRatio * 100).toFixed(0)}% < ${f.MIN_PROFITABLE_DAY_PCT}%`);
  if (m.winStreak < f.MIN_WIN_STREAK) reasons.push(`best win streak ${m.winStreak} < ${f.MIN_WIN_STREAK}`);
  if (f.MAX_TRADES_PER_ACTIVE_DAY > 0 && m.tradesPerActiveDay > f.MAX_TRADES_PER_ACTIVE_DAY) {
    reasons.push(`${m.tradesPerActiveDay.toFixed(0)} trades per active day looks like a bot`);
  }
  if (m.medianHoldMin !== null && m.medianHoldMin < f.MIN_MEDIAN_HOLD_MIN) reasons.push(`median hold ${m.medianHoldMin.toFixed(1)} min (too fast to copy)`);
  if (f.MAX_MEV_SHARE_PCT > 0 && m.mevShare * 100 > f.MAX_MEV_SHARE_PCT) reasons.push(`${(m.mevShare * 100).toFixed(0)}% MEV-style trades`);
  if (idleDays > f.MAX_INACTIVE_DAYS) reasons.push(`inactive for ${Number.isFinite(idleDays) ? idleDays.toFixed(0) : '?'} days`);

  const score = scoreWallet(m, now);
  if (reasons.length === 0 && score < f.MIN_SCORE) reasons.push(`score ${score} < ${f.MIN_SCORE}`);
  return { ok: reasons.length === 0, score, reasons };
}

/**
 * DexTrading's report card does not include wallet age, active days, win streak or a 90-day
 * closed-token count. Those failures are dropped. A handful of closed coins still rejects.
 */
export function withoutUnmeasuredDexReasons(reasons: string[], closedTokens: number): string[] {
  return reasons.filter((reason) => {
    if (/^wallet age /.test(reason)) return false;
    if (/^\d+ active days /.test(reason)) return false;
    if (/^profitable days /.test(reason)) return false;
    if (/^best win streak /.test(reason)) return false;
    if (/trades per active day/.test(reason)) return false;
    if (/^only \d+ closed tokens /.test(reason) && closedTokens >= 4) return false;
    return true;
  });
}

/** Points scoreWallet assigns to profitable-day ratio (10), win streak (10) and active days (5). */
const DEX_UNMEASURED_POINTS = 25;

/** Stretch a score that had those three buckets stuck at zero back onto 0..100. */
export function rescaleDexScore(score: number): number {
  const scale = 100 / (100 - DEX_UNMEASURED_POINTS);
  return Math.round(Math.min(100, Math.max(0, score) * scale) * 10) / 10;
}

export function applyDexPartial(verdict: WalletVerdict, closedTokens: number, f: Filters): WalletVerdict {
  const score = rescaleDexScore(verdict.score);
  const reasons = withoutUnmeasuredDexReasons(verdict.reasons, closedTokens).filter((reason) => !/^score /.test(reason));
  if (reasons.length === 0 && score < f.MIN_SCORE) reasons.push(`score ${score} < ${f.MIN_SCORE}`);
  return { ok: reasons.length === 0, score, reasons };
}

// Mobula labels that mean "not a person we can copy".
export const BAD_LABELS = new Set(['sniper', 'insider', 'bundler', 'dev', 'liquidityPool', 'locker', 'freshTrader', 'freshTrader30d']);

export interface Candidate {
  trader: Trader;
  priority: number;
}

/**
 * Picks wallets worth a full history check from a token's trader list: profitable on this token,
 * not a sniper/insider/dev/pool, not a whale, and not already known.
 */
export function selectCandidates(traders: Trader[], f: Filters, exclude: ReadonlySet<string>, known: ReadonlySet<string>): Candidate[] {
  const merged = new Map<string, Trader>();
  for (const t of traders) {
    const previous = merged.get(t.wallet);
    merged.set(t.wallet, previous ? { ...previous, labels: [...new Set([...previous.labels, ...t.labels])] } : t);
  }
  const out: Candidate[] = [];
  for (const t of merged.values()) {
    if (exclude.has(t.wallet) || known.has(t.wallet) || BURN_ADDRESSES.has(t.wallet)) continue;
    if (t.labels.some((l) => BAD_LABELS.has(l))) continue;
    if (t.realizedPnlUsd < f.CANDIDATE_MIN_PNL_USD) continue;
    if (t.buys < 1 || t.sells < 1) continue;
    if (f.CANDIDATE_MAX_SUPPLY_PCT > 0 && t.percentOfSupply > f.CANDIDATE_MAX_SUPPLY_PCT) continue;
    const priority =
      Math.log10(Math.max(t.realizedPnlUsd, 1)) * 10 + (t.labels.includes('smartTrader') ? 10 : 0) + (t.labels.includes('proTrader') ? 5 : 0);
    out.push({ trader: t, priority });
  }
  return out.sort((a, b) => b.priority - a.priority).slice(0, f.CANDIDATE_MAX_PER_TOKEN);
}
