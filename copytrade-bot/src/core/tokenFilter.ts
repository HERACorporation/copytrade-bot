import type { Filters } from '../config.ts';
import { pct, usd } from '../format.ts';
import type { TokenMarket } from '../types.ts';

// 'discovery' = stage 1 (find pumped tokens). 'signal' = a watched wallet just bought the token.
export type FilterMode = 'discovery' | 'signal';

export function isPumping(m: TokenMarket, f: Filters): boolean {
  return m.change.h1 >= f.PUMP_H1_PCT || m.change.h6 >= f.PUMP_H6_PCT || m.change.h24 >= f.PUMP_H24_PCT;
}

export function ageMinutes(m: TokenMarket, now: number): number | null {
  return m.pairCreatedAt === null ? null : Math.max(0, (now - m.pairCreatedAt) / 60_000);
}

/** Market-side checks only (security is checked separately). Returns the list of reasons to reject. */
export function checkMarket(m: TokenMarket, f: Filters, now: number, mode: FilterMode): string[] {
  const reasons: string[] = [];
  if (!(m.priceUsd > 0)) reasons.push('no price');

  if (mode === 'discovery' || f.SIGNAL_REQUIRE_PUMP > 0) {
    if (!isPumping(m, f)) {
      reasons.push(`not pumping (1h ${pct(m.change.h1)}, 6h ${pct(m.change.h6)}, 24h ${pct(m.change.h24)})`);
    }
  }

  const age = ageMinutes(m, now);
  const minAge = mode === 'discovery' ? f.MIN_TOKEN_AGE_MIN : f.SIGNAL_MIN_TOKEN_AGE_MIN;
  if (age === null) {
    reasons.push('unknown token age');
  } else {
    if (age < minAge) reasons.push(`too new (${Math.round(age)} min < ${minAge} min)`);
    if (f.MAX_TOKEN_AGE_DAYS > 0 && age > f.MAX_TOKEN_AGE_DAYS * 1440) {
      reasons.push(`too old (${(age / 1440).toFixed(0)} days > ${f.MAX_TOKEN_AGE_DAYS})`);
    }
  }

  const minLiquidity = mode === 'discovery' ? f.MIN_LIQUIDITY_USD : f.SIGNAL_MIN_LIQUIDITY_USD;
  if (m.liquidityUsd < minLiquidity) reasons.push(`liquidity ${usd(m.liquidityUsd)} < ${usd(minLiquidity)}`);

  if (mode === 'discovery') {
    if (m.volume.h24 < f.MIN_VOLUME_H24_USD) reasons.push(`24h volume ${usd(m.volume.h24)} < ${usd(f.MIN_VOLUME_H24_USD)}`);
    const txns = m.txnsH1.buys + m.txnsH1.sells;
    if (txns < f.MIN_TXNS_H1) reasons.push(`${txns} trades in 1h < ${f.MIN_TXNS_H1}`);
    if (m.marketCapUsd !== null && m.marketCapUsd < f.MIN_MCAP_USD) reasons.push(`market cap ${usd(m.marketCapUsd)} < ${usd(f.MIN_MCAP_USD)}`);
  }
  if (f.MAX_MCAP_USD > 0 && m.marketCapUsd !== null && m.marketCapUsd > f.MAX_MCAP_USD) {
    reasons.push(`market cap ${usd(m.marketCapUsd)} > ${usd(f.MAX_MCAP_USD)}`);
  }
  return reasons;
}

/** Cheap pre-check used to decide which candidates are worth spending security API calls on. */
export function worthChecking(m: TokenMarket, f: Filters, now: number): boolean {
  return checkMarket(m, f, now, 'discovery').length === 0;
}
