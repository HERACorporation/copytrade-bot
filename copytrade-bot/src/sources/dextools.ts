import { IGNORED_TOKENS } from '../chain/constants.ts';
import type { Filters } from '../config.ts';
import { Budget, fetchJson } from '../http.ts';
import type { Env } from '../types.ts';
import { isAddress, lc, num } from '../util.ts';

// OPTIONAL source. DEXTools needs an API key, and its docs are rendered with JavaScript so the exact
// response shapes could not be verified while this was written. Everything here is therefore defensive:
// any failure is logged by the caller and the cycle continues with the free sources.

export interface DextoolsClient {
  rankings(): Promise<string[]>;
  audit(address: string): Promise<string[]>;
}

const yes = (v: unknown): boolean => v === true || (typeof v === 'string' && v.toLowerCase() === 'yes');
const no = (v: unknown): boolean => v === false || (typeof v === 'string' && v.toLowerCase() === 'no');

/** Token addresses found in a ranking response (main token, or the side token when the main one is WBNB/USDT...). */
export function tokensFromRanking(json: unknown): string[] {
  const data = (json as any)?.data;
  const rows: any[] = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : [];
  const out = new Set<string>();
  for (const row of rows) {
    for (const candidate of [row?.mainToken?.address, row?.sideToken?.address, row?.token?.address]) {
      if (typeof candidate !== 'string') continue;
      const address = lc(candidate);
      if (isAddress(address) && !IGNORED_TOKENS.has(address)) {
        out.add(address);
        break;
      }
    }
  }
  return [...out];
}

/** Reasons found in an audit response. Only explicit bad flags count; unknown fields are ignored. */
export function evaluateAudit(json: unknown, f: Filters): string[] {
  const d = (json as any)?.data ?? json;
  if (!d || typeof d !== 'object') return [];
  const reasons: string[] = [];
  if (yes(d.isHoneypot)) reasons.push('honeypot (DEXTools)');
  if (no(d.isOpenSource)) reasons.push('contract not verified (DEXTools)');
  if (yes(d.isMintable)) reasons.push('mintable (DEXTools)');
  if (yes(d.isBlacklisted)) reasons.push('blacklist function (DEXTools)');
  if (yes(d.slippageModifiable)) reasons.push('tax can be changed (DEXTools)');
  if (yes(d.transferPausable)) reasons.push('transfers can be paused (DEXTools)');
  if (yes(d.isPotentiallyScam)) reasons.push('flagged as potential scam (DEXTools)');
  const buy = num(d.buyTax?.max ?? d.buyTax, Number.NaN);
  const sell = num(d.sellTax?.max ?? d.sellTax, Number.NaN);
  if (f.MAX_BUY_TAX_PCT > 0 && buy > f.MAX_BUY_TAX_PCT) reasons.push(`buy tax ${buy}% (DEXTools)`);
  if (f.MAX_SELL_TAX_PCT > 0 && sell > f.MAX_SELL_TAX_PCT) reasons.push(`sell tax ${sell}% (DEXTools)`);
  return reasons;
}

export function makeDextools(env: Env, budget: Budget, f: Filters): DextoolsClient | null {
  const key = env.DEXTOOLS_API_KEY;
  if (!key) return null;
  const plan = env.DEXTOOLS_PLAN || 'trial';
  const base = `https://public-api.dextools.io/${plan}/v2`;
  const headers = { 'x-api-key': key };
  return {
    async rankings(): Promise<string[]> {
      const [gainers, hot] = await Promise.allSettled([
        fetchJson<unknown>(budget, `${base}/ranking/bsc/gainers`, { headers, retries: 0 }),
        fetchJson<unknown>(budget, `${base}/ranking/bsc/hotpools`, { headers, retries: 0 }),
      ]);
      const out = new Set<string>();
      if (gainers.status === 'fulfilled') for (const a of tokensFromRanking(gainers.value)) out.add(a);
      if (hot.status === 'fulfilled') for (const a of tokensFromRanking(hot.value)) out.add(a);
      if (gainers.status === 'rejected' && hot.status === 'rejected') throw gainers.reason;
      return [...out];
    },
    async audit(address: string): Promise<string[]> {
      const json = await fetchJson<unknown>(budget, `${base}/token/bsc/${address}/audit`, { headers, retries: 0 });
      return evaluateAudit(json, f);
    },
  };
}
