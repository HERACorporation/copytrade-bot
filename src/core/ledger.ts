import { median, utcDay } from '../util.ts';
import { WBNB } from '../chain/constants.ts';
import type { TokenMarket } from '../types.ts';
import type { Ctx } from './ctx.ts';

// Daily money counters live in the kv table under keys that end in :YYYY-MM-DD (old days are pruned).
// Counters are kept per mode so that paper trading never uses up the real limits.

const key = (prefix: string, mode: string, now: number): string => `${prefix}:${mode}:${utcDay(now)}`;

export const boughtToday = (ctx: Ctx, mode: string): number => ctx.kv.num(key('buy', mode, ctx.now));
export const lostToday = (ctx: Ctx, mode: string): number => ctx.kv.num(key('loss', mode, ctx.now));

export function recordBuy(ctx: Ctx, mode: string, bnb: number): void {
  ctx.kv.incr(key('buy', mode, ctx.now), bnb);
}

/** Adds to today's realised loss when a position closed below its cost. */
export function recordClose(ctx: Ctx, mode: string, pnlBnb: number): void {
  if (pnlBnb < 0) ctx.kv.incr(key('loss', mode, ctx.now), -pnlBnb);
}

/** The reason a new position may not be opened with real/simulated money, or null when it may. */
export function limitReason(ctx: Ctx, mode: 'paper' | 'live', openCount: number): string | null {
  const m = ctx.cfg.money;
  if (openCount >= m.maxOpen) return `به سقف پوزیشن‌های باز رسیده (${m.maxOpen})`;
  if (boughtToday(ctx, mode) + m.buyBnb > m.maxDailyBuyBnb + 1e-9) return `به سقف خرید روزانه رسیده (${m.maxDailyBuyBnb} BNB)`;
  if (lostToday(ctx, mode) >= m.dailyLossLimitBnb - 1e-9 && m.dailyLossLimitBnb > 0) return `به سقف ضرر روزانه رسیده (${m.dailyLossLimitBnb} BNB)`;
  return null;
}

/**
 * USD price of BNB, learned for free from WBNB-quoted pools (usd price / price in BNB) and remembered
 * for a few hours in case a run has no such pool.
 */
export function learnBnbUsd(ctx: Ctx, markets: Iterable<TokenMarket>): number | null {
  const samples: number[] = [];
  for (const m of markets) if (m.quoteAddress === WBNB && m.priceNative > 0 && m.priceUsd > 0) samples.push(m.priceUsd / m.priceNative);
  const fresh = median(samples);
  const cached = ctx.kv.num('bnbusd', 0);
  const at = ctx.kv.num('bnbusd:at', 0);
  if (fresh !== null && fresh > 0) {
    if (Math.abs(fresh / (cached || fresh) - 1) > 0.005 || ctx.now - at > 600_000) {
      ctx.kv.set('bnbusd', String(fresh));
      ctx.kv.set('bnbusd:at', String(ctx.now));
    }
    return fresh;
  }
  return cached > 0 && ctx.now - at < 6 * 3_600_000 ? cached : null;
}
