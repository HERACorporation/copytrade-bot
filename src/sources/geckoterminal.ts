import { IGNORED_TOKENS } from '../chain/constants.ts';
import { Budget, fetchJson } from '../http.ts';
import { isAddress, lc } from '../util.ts';

const BASE = 'https://api.geckoterminal.com/api/v2';
const HEADERS = { accept: 'application/json;version=20230302' };

/** Base-token addresses of the pools in a GeckoTerminal list response. */
export function tokensFromPools(json: unknown): string[] {
  const rows = Array.isArray((json as any)?.data) ? (json as any).data : [];
  const out = new Set<string>();
  for (const row of rows) {
    const id = row?.relationships?.base_token?.data?.id;
    if (typeof id !== 'string') continue;
    const address = lc(id.replace(/^bsc_/i, ''));
    if (isAddress(address) && !IGNORED_TOKENS.has(address)) out.add(address);
  }
  return [...out];
}

export type TrendingWindow = '5m' | '1h' | '6h' | '24h';

/** Free, keyless (about 30 calls per minute). */
export async function trendingTokens(budget: Budget, duration: TrendingWindow): Promise<string[]> {
  const json = await fetchJson<unknown>(budget, `${BASE}/networks/bsc/trending_pools?duration=${duration}&page=1`, {
    headers: HEADERS,
    cooldown: true,
  });
  return tokensFromPools(json);
}

export async function newTokens(budget: Budget): Promise<string[]> {
  const json = await fetchJson<unknown>(budget, `${BASE}/networks/bsc/new_pools?page=1`, { headers: HEADERS, cooldown: true });
  return tokensFromPools(json);
}
