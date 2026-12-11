import { IGNORED_TOKENS } from '../chain/constants.ts';
import { Budget, fetchJson } from '../http.ts';
import type { WalletMetrics } from '../types.ts';
import { isAddress, lc, num } from '../util.ts';

// Public read-only MCP. No key. The tool payload is JSON inside result.content[0].text.
const MCP = 'https://dextrading.com/api/mcp';

export interface DexTrader {
  wallet: string;
  style: string;
  profitTakenUsd: number;
  allInUsd: number;
  roiPct: number;
  winRatePct: number;
  wins: number;
  losses: number;
  trades: number;
  coinsTraded: number;
  returned2x: number;
  medianHoldMin: number | null;
  lastTradeAt: number | null;
  topWinShare: number;
  verdict: string;
  cautions: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** "8.6 h", "89 min ago", "2 days" -> minutes. */
export function parseDurationMin(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /([\d.]+)\s*(minutes|minute|mins|min|hours|hour|hrs|hr|days|day|h|d|m)\b/i.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = match[2]!.toLowerCase();
  const minutes = unit.startsWith('d') ? 1440 : unit.startsWith('h') ? 60 : 1;
  return amount * minutes;
}

function shareOfProfit(value: unknown): number {
  const n = num(value);
  if (n <= 0) return 0;
  return n > 1 ? n / 100 : n;
}

export function parseTrader(raw: any, now: number): DexTrader | null {
  const wallet = typeof raw?.wallet === 'string' ? lc(raw.wallet) : '';
  if (!isAddress(wallet)) return null;
  const holdMin = parseDurationMin(raw.medianHold);
  const agoMin = parseDurationMin(raw.lastTrade);
  return {
    wallet,
    style: String(raw.style ?? '').slice(0, 48),
    profitTakenUsd: num(raw.profitTakenUsd),
    allInUsd: num(raw.allInUsd),
    roiPct: num(raw.roiPct),
    winRatePct: num(raw.winRatePct),
    wins: num(raw.wins),
    losses: num(raw.losses),
    trades: num(raw.trades),
    coinsTraded: num(raw.coins?.traded),
    returned2x: num(raw.coins?.returned2xOrMore),
    medianHoldMin: holdMin,
    lastTradeAt: agoMin === null ? null : now - agoMin * 60_000,
    topWinShare: shareOfProfit(raw.bestCoin?.shareOfProfitPct),
    verdict: String(raw.verdict ?? ''),
    cautions: strings(raw.cautions),
  };
}

export function parseReport(json: unknown, now: number): DexTrader | null {
  const root = json as any;
  const trader = parseTrader(root?.reportCard ?? root, now);
  if (!trader) return null;
  if (typeof root?.verdict === 'string' && root.verdict) trader.verdict = root.verdict;
  if (trader.cautions.length === 0) trader.cautions = strings(root?.cautions);
  return trader;
}

export function tradersFromRanking(json: unknown, now: number): DexTrader[] {
  const rows = Array.isArray((json as any)?.traders) ? (json as any).traders : [];
  return rows.map((row: unknown) => parseTrader(row, now)).filter((t: DexTrader | null): t is DexTrader => t !== null);
}

export function tokensFromSmartMoney(json: unknown): string[] {
  const coins = Array.isArray((json as any)?.coins) ? (json as any).coins : [];
  const out = new Set<string>();
  for (const coin of coins) {
    const address = typeof coin?.address === 'string' ? lc(coin.address) : '';
    if (isAddress(address) && !IGNORED_TOKENS.has(address)) out.add(address);
  }
  return [...out];
}

/**
 * Report cards have profit, win rate, ROI, hold time and recency, but not wallet age,
 * active-day split, win streak or per-trade history. Zeros there mean "not measured".
 */
export function metricsFromCard(card: DexTrader): WalletMetrics {
  const closed = card.wins + card.losses || card.coinsTraded;
  const realized = card.allInUsd === 0 ? card.profitTakenUsd : Math.min(card.profitTakenUsd, card.allInUsd);
  return {
    winRate: card.winRatePct / 100,
    closedTokens: closed,
    bigWins: card.returned2x,
    realizedPnlUsd: realized,
    roi: card.roiPct / 100,
    activeDays: 0,
    profitableDayRatio: 0,
    winStreak: 0,
    tradesPerActiveDay: 0,
    medianHoldMin: card.medianHoldMin,
    holdSamples: card.medianHoldMin === null ? 0 : closed,
    mevShare: 0,
    topWinShare: card.topWinShare,
    walletAgeDays: 0,
    lastTradeAt: card.lastTradeAt,
    tradeCount: card.trades,
    labels: ['dextrading', card.style].filter((s) => s !== ''),
  };
}

/** Reasons to reject even when the numeric filters that the card can answer are fine. */
export function cardObjections(card: DexTrader): string[] {
  const reasons: string[] = [];
  if (!/good/i.test(card.verdict)) reasons.push(`DexTrading verdict: ${card.verdict || 'unknown'}`);
  for (const caution of card.cautions) reasons.push(caution);
  return reasons;
}

async function callTool(budget: Budget, name: string, args: Record<string, unknown>): Promise<unknown> {
  const json = await fetchJson<any>(budget, MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    timeoutMs: 20_000,
  });
  if (json?.error) throw new Error(`DexTrading: ${json.error.message ?? 'error'}`);
  const text = Array.isArray(json?.result?.content) ? json.result.content.find((c: any) => c?.type === 'text')?.text : undefined;
  if (typeof text !== 'string' || text === '') throw new Error('DexTrading: empty result');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('DexTrading: result was not JSON');
  }
}

export async function smartMoneyTokens(budget: Budget): Promise<string[]> {
  const json = await callTool(budget, 'smart_money_buying_now', { chain: 'bsc', period: '24h', limit: 15 });
  return tokensFromSmartMoney(json);
}

export async function copyTraders(budget: Budget, period: '7d' | '30d', now: number): Promise<DexTrader[]> {
  const json = await callTool(budget, 'find_traders_to_copy', { chain: 'bsc', period, style: 'any', limit: 10 });
  return tradersFromRanking(json, now);
}

export async function traderReport(budget: Budget, wallet: string, now: number): Promise<DexTrader> {
  const json = await callTool(budget, 'trader_report_card', { wallet, chain: 'bsc' });
  const card = parseReport(json, now);
  if (!card) throw new Error('DexTrading: report card had no wallet');
  return card;
}
