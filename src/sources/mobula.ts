import { IGNORED_TOKENS } from '../chain/constants.ts';
import type { Kv } from '../db.ts';
import { Budget, HttpError, fetchJson } from '../http.ts';
import { DAY_MS, isAddress, lc, num, parseTime, timing, utcDay } from '../util.ts';

// Mobula REST API v2. Auth header is the raw key (no "Bearer"). BNB Smart Chain = "evm:56".
// The docs name the chain parameter differently on different pages (blockchain / chainId / blockchains /
// chainIds), so each request is tried with both names and the working variant is remembered.
const BASE = 'https://api.mobula.io/api/2';
const CHAIN = 'evm:56';

export interface Trader {
  wallet: string;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  buys: number;
  sells: number;
  volumeBuyUsd: number;
  volumeSellUsd: number;
  avgBuyPriceUsd: number;
  firstTradeAt: number | null;
  lastTradeAt: number | null;
  fundedAt: number | null;
  labels: string[];
  percentOfSupply: number;
  tokenAmountUsd: number;
}

export interface Trade {
  type: 'buy' | 'sell';
  operation: string; // regular | mev | mev_sandwiched | ...
  token: string; // the traded (base) token, lower case
  symbol: string;
  amountUsd: number;
  amountTokens: number;
  priceUsd: number;
  time: number; // ms
  tx: string;
  labels: string[];
}

export class CreditsExhausted extends Error {
  constructor() {
    super('Mobula daily credit budget is used up');
    this.name = 'CreditsExhausted';
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function mapTrader(raw: any): Trader | null {
  const wallet = typeof raw?.walletAddress === 'string' ? lc(raw.walletAddress) : '';
  if (!isAddress(wallet)) return null;
  return {
    wallet,
    realizedPnlUsd: num(raw.realizedPnlUSD),
    unrealizedPnlUsd: num(raw.unrealizedPnlUSD),
    buys: num(raw.buys),
    sells: num(raw.sells),
    volumeBuyUsd: num(raw.volumeBuyUSD),
    volumeSellUsd: num(raw.volumeSellUSD),
    avgBuyPriceUsd: num(raw.avgBuyPriceUSD),
    firstTradeAt: parseTime(raw.firstTradeAt),
    lastTradeAt: parseTime(raw.lastTradeAt),
    fundedAt: parseTime(raw.walletFundAt),
    labels: strings(raw.labels),
    percentOfSupply: num(raw.percentageOfTotalSupply),
    tokenAmountUsd: num(raw.tokenAmountUSD),
  };
}

export function mapTrade(raw: any): Trade | null {
  const type = raw?.type === 'buy' ? 'buy' : raw?.type === 'sell' ? 'sell' : null;
  if (!type) return null;
  const token = typeof raw.baseToken?.address === 'string' ? lc(raw.baseToken.address) : '';
  if (!isAddress(token) || IGNORED_TOKENS.has(token)) return null; // only meme-coin trades count
  const time = parseTime(raw.date);
  const amountUsd = num(raw.baseTokenAmountUSD) || num(raw.quoteTokenAmountUSD);
  const amountTokens = num(raw.baseTokenAmount);
  if (time === null || !(amountUsd > 0) || !(amountTokens > 0)) return null;
  return {
    type,
    operation: String(raw.operation ?? 'regular'),
    token,
    symbol: String(raw.baseToken?.symbol ?? '?').slice(0, 24),
    amountUsd,
    amountTokens,
    priceUsd: num(raw.baseTokenPriceUSD),
    time,
    tx: String(raw.transactionHash ?? ''),
    labels: strings(raw.labels),
  };
}

interface MobulaOptions {
  key: string;
  budget: Budget;
  kv: Kv;
  dailyCap: number;
  now: number;
}

export class Mobula {
  private readonly key: string;
  private readonly budget: Budget;
  private readonly kv: Kv;
  private readonly dailyCap: number;
  private readonly now: number;
  private lastCallAt = 0;

  constructor(o: MobulaOptions) {
    this.key = o.key;
    this.budget = o.budget;
    this.kv = o.kv;
    this.dailyCap = o.dailyCap;
    this.now = o.now;
  }

  private creditKey(): string {
    return `mobula:credits:${utcDay(this.now)}`;
  }

  creditsUsed(): number {
    return this.kv.num(this.creditKey());
  }

  creditsLeft(): number {
    return Math.max(0, this.dailyCap - this.creditsUsed());
  }

  private async request(path: string, params: Record<string, string | number>, chainNames: [string, string], credits: number): Promise<any> {
    if (this.creditsLeft() < credits) throw new CreditsExhausted();
    const variantKey = `mobula:variant:${path}`;
    const saved = this.kv.num(variantKey, 0);
    const order = [saved, ...[0, 1, 2].filter((i) => i !== saved)];
    let lastError: unknown;
    for (const variant of order) {
      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) query.set(k, String(v));
      if (variant !== 2) query.set(chainNames[0], CHAIN);
      if (variant !== 1) query.set(chainNames[1], CHAIN);
      // free plan: 1 request per second
      const wait = this.lastCallAt + 1100 - Date.now();
      if (wait > 0) await timing.sleep(wait);
      this.lastCallAt = Date.now();
      try {
        const json = await fetchJson<any>(this.budget, `${BASE}${path}?${query.toString()}`, {
          headers: { authorization: this.key },
          timeoutMs: 15_000,
        });
        this.kv.incr(this.creditKey(), credits);
        if (variant !== saved) this.kv.set(variantKey, String(variant));
        return json;
      } catch (error) {
        if (error instanceof HttpError && (error.status === 400 || error.status === 422)) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  /** Traders of one token with their PnL and Mobula labels (1 credit per call). */
  async tokenTraders(token: string, label?: string, limit = 300): Promise<Trader[]> {
    const params: Record<string, string | number> = { address: token, limit };
    if (label) params.label = label;
    const json = await this.request('/token/trader-positions', params, ['blockchain', 'chainId'], 1);
    const rows: unknown[] = Array.isArray(json?.data) ? json.data : [];
    return rows.map(mapTrader).filter((t): t is Trader => t !== null);
  }

  /** Newest trades first, 100 per page, 1 credit per page. */
  async walletTrades(wallet: string, days: number, maxPages: number): Promise<{ trades: Trade[]; pages: number; complete: boolean }> {
    const from = this.now - days * DAY_MS;
    const trades: Trade[] = [];
    let pages = 0;
    let complete = false;
    for (let page = 0; page < maxPages; page++) {
      if (this.creditsLeft() < 1) break;
      const json = await this.request(
        '/wallet/trades',
        { wallet, limit: 100, offset: page * 100, order: 'desc', from },
        ['chainIds', 'blockchains'],
        1,
      );
      pages += 1;
      const rows: unknown[] = Array.isArray(json?.data) ? json.data : [];
      for (const row of rows) {
        const trade = mapTrade(row);
        if (trade) trades.push(trade);
      }
      if (rows.length < 100) {
        complete = true;
        break;
      }
    }
    return { trades, pages, complete };
  }
}
