import type { Trade } from '../sources/mobula.ts';
import type { WalletMetrics } from '../types.ts';
import { DAY_MS, median, utcDay } from '../util.ts';

interface Position {
  qty: number;
  cost: number;
  matchedCost: number;
  realized: number;
  firstBuy: number | null;
  lastSell: number;
  sells: number;
}

/**
 * Turns a wallet's trade list into the numbers the filters need. Accounting is average-cost per token:
 * a sell realises PnL against the average buy price of what is still held. Sells of tokens bought before
 * the fetched window have no known cost and are ignored (they would only add noise).
 */
export function computeWalletMetrics(trades: Trade[], now: number, fundedAt: number | null = null): WalletMetrics {
  const sorted = trades.filter((t) => t.amountUsd > 0 && t.amountTokens > 0 && t.time > 0).sort((a, b) => a.time - b.time);
  const positions = new Map<string, Position>();
  const dayPnl = new Map<string, number>();
  const days = new Set<string>();
  const labels = new Set<string>();
  let mev = 0;

  for (const t of sorted) {
    days.add(utcDay(t.time));
    for (const label of t.labels) labels.add(label);
    if (t.operation === 'mev') mev += 1;
    let p = positions.get(t.token);
    if (!p) {
      p = { qty: 0, cost: 0, matchedCost: 0, realized: 0, firstBuy: null, lastSell: 0, sells: 0 };
      positions.set(t.token, p);
    }
    if (t.type === 'buy') {
      p.qty += t.amountTokens;
      p.cost += t.amountUsd;
      if (p.firstBuy === null) p.firstBuy = t.time;
      continue;
    }
    if (p.qty <= 0) continue; // sell without a known cost basis
    const matched = Math.min(t.amountTokens, p.qty);
    const proceeds = t.amountUsd * (matched / t.amountTokens);
    const basis = p.cost * (matched / p.qty);
    const realized = proceeds - basis;
    p.qty -= matched;
    p.cost -= basis;
    p.matchedCost += basis;
    p.realized += realized;
    p.lastSell = t.time;
    p.sells += 1;
    const day = utcDay(t.time);
    dayPnl.set(day, (dayPnl.get(day) ?? 0) + realized);
  }

  const closed = [...positions.values()].filter((p) => p.sells > 0 && p.matchedCost > 0);
  const wins = closed.filter((p) => p.realized > 0).length;
  const bigWins = closed.filter((p) => p.realized / p.matchedCost >= 0.5).length;
  const realizedPnlUsd = closed.reduce((s, p) => s + p.realized, 0);
  const matchedCost = closed.reduce((s, p) => s + p.matchedCost, 0);

  let winStreak = 0;
  let run = 0;
  for (const p of [...closed].sort((a, b) => a.lastSell - b.lastSell)) {
    run = p.realized > 0 ? run + 1 : 0;
    winStreak = Math.max(winStreak, run);
  }

  const profitableDays = [...dayPnl.values()].filter((v) => v > 0).length;
  const holds = closed.filter((p) => p.firstBuy !== null).map((p) => (p.lastSell - (p.firstBuy as number)) / 60_000);
  const positive = closed.filter((p) => p.realized > 0).map((p) => p.realized);
  const positiveSum = positive.reduce((s, v) => s + v, 0);
  const first = sorted.length ? sorted[0]!.time : null;
  const last = sorted.length ? sorted[sorted.length - 1]!.time : null;
  const since = fundedAt ?? first;

  return {
    winRate: closed.length ? wins / closed.length : 0,
    closedTokens: closed.length,
    bigWins,
    realizedPnlUsd,
    roi: matchedCost > 0 ? realizedPnlUsd / matchedCost : 0,
    activeDays: days.size,
    profitableDayRatio: dayPnl.size ? profitableDays / dayPnl.size : 0,
    winStreak,
    tradesPerActiveDay: days.size ? sorted.length / days.size : 0,
    medianHoldMin: median(holds),
    holdSamples: holds.length,
    mevShare: sorted.length ? mev / sorted.length : 0,
    topWinShare: positiveSum > 0 ? Math.max(...positive) / positiveSum : 0,
    walletAgeDays: since === null ? 0 : Math.max(0, (now - since) / DAY_MS),
    lastTradeAt: last,
    tradeCount: sorted.length,
    labels: [...labels],
  };
}
