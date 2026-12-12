import { Budget, fetchJson } from '../http.ts';
import type { TokenMarket } from '../types.ts';
import { chunk, isAddress, lc, num } from '../util.ts';

const BASE = 'https://api.dexscreener.com';

/** Turns DexScreener pair objects into one TokenMarket per wanted token (best pool by liquidity). */
export function parsePairs(rawPairs: unknown, wanted: string[]): Map<string, TokenMarket> {
  const list = Array.isArray(rawPairs) ? rawPairs : [];
  const byToken = new Map<string, any[]>();
  for (const pair of list) {
    if (!pair || typeof pair !== 'object' || pair.chainId !== 'bsc') continue;
    const base = typeof pair.baseToken?.address === 'string' ? lc(pair.baseToken.address) : '';
    if (!isAddress(base)) continue;
    const bucket = byToken.get(base);
    if (bucket) bucket.push(pair);
    else byToken.set(base, [pair]);
  }

  const out = new Map<string, TokenMarket>();
  for (const address of wanted.map(lc)) {
    const pairs = byToken.get(address);
    if (!pairs || pairs.length === 0) continue;
    const best = pairs.reduce((a, b) => (num(b.liquidity?.usd) > num(a.liquidity?.usd) ? b : a));
    const four = (o: any): { m5: number; h1: number; h6: number; h24: number } => ({
      m5: num(o?.m5),
      h1: num(o?.h1),
      h6: num(o?.h6),
      h24: num(o?.h24),
    });
    out.set(address, {
      address,
      symbol: String(best.baseToken?.symbol ?? '?').slice(0, 24),
      name: String(best.baseToken?.name ?? '').slice(0, 48),
      pairAddress: lc(String(best.pairAddress ?? '')),
      dexId: String(best.dexId ?? ''),
      labels: Array.isArray(best.labels) ? best.labels.map(String) : [],
      quoteAddress: lc(String(best.quoteToken?.address ?? '')),
      priceUsd: num(best.priceUsd),
      priceNative: num(best.priceNative),
      liquidityUsd: num(best.liquidity?.usd),
      volume: four(best.volume),
      change: four(best.priceChange),
      txnsH1: { buys: num(best.txns?.h1?.buys), sells: num(best.txns?.h1?.sells) },
      pairCreatedAt: typeof best.pairCreatedAt === 'number' && best.pairCreatedAt > 0 ? best.pairCreatedAt : null,
      marketCapUsd: best.marketCap != null ? num(best.marketCap) : best.fdv != null ? num(best.fdv) : null,
      allPairs: pairs.map((p) => lc(String(p.pairAddress ?? ''))).filter(isAddress),
    });
  }
  return out;
}

/** One request per 30 tokens. */
export async function fetchMarkets(budget: Budget, addresses: string[]): Promise<Map<string, TokenMarket>> {
  const unique = [...new Set(addresses.map(lc).filter(isAddress))];
  const out = new Map<string, TokenMarket>();
  for (const group of chunk(unique, 30)) {
    const json = await fetchJson<unknown>(budget, `${BASE}/tokens/v1/bsc/${group.join(',')}`, { cooldown: true });
    for (const [address, market] of parsePairs(json, group)) out.set(address, market);
  }
  return out;
}
