import { IGNORED_TOKENS } from '../chain/constants.ts';
import { Budget, fetchJson } from '../http.ts';
import { isAddress, lc } from '../util.ts';

// DexTrading publishes a free, keyless, read-only MCP server (stateless JSON-RPC over HTTP).
// Every call is one POST. The tool result is JSON text inside result.content[0].text.
// Tools: find_traders_to_copy, trader_report_card, compare_traders, build_copy_squad, smart_money_buying_now.
// There is no price / liquidity / security tool: those stay with DexScreener, DexPaprika, GoPlus and honeypot.is.
export const DEXTRADING_MCP = 'https://dextrading.com/api/mcp';

export type DexPeriod = '24h' | '7d' | '30d';

/** One row of a report card. Only the fields marked "documented" are known to exist; the rest are read if the server sends them. */
export interface DexTrader {
  wallet: string;
  rank: string;
  style: string;
  profitTakenUsd: number | null; // documented
  allInUsd: number | null; // documented: profit with unsold coins counted
  winRatePct: number | null; // documented
  wins: number | null; // documented
  losses: number | null; // documented
  medianHoldMin: number | null; // documented as text such as "1.9 h"
  bestCoin: { coin: string; multiple: number | null; sharePct: number | null } | null; // documented
  verdict: string; // documented ("good pick" is the only value seen in public examples)
  cautions: string[]; // documented
  roiPct: number | null; // not documented
  coinsTraded: number | null; // not documented
  returned2x: number | null; // not documented
  lastTradeAt: number | null; // not documented
}

export interface SmartCoin {
  address: string;
  symbol: string;
  signal: string;
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const SCALE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/** 12.5, "12.5", "$1,234", "+8.2%", "x3.4", "$6.12M" -> number. null when it is not a number. */
export function parseNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const m = /^(-?\d*\.?\d+)([kmb])?$/i.exec(value.replace(/[\s$,+%x×]/gi, ''));
  if (!m) return null;
  return Number(m[1]) * (SCALE[(m[2] ?? '').toLowerCase()] ?? 1);
}

/** "8.6 h", "89 min ago", "2 days" -> minutes. */
export function parseDurationMin(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /(\d*\.?\d+)\s*(minutes|minute|mins|min|hours|hour|hrs|hr|days|day|h|d|m)\b/i.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = match[2]!.toLowerCase();
  return amount * (unit.startsWith('d') ? 1440 : unit.startsWith('h') ? 60 : 1);
}

const pick = (raw: Record<string, any>, ...keys: string[]): unknown => {
  for (const key of keys) if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  return undefined;
};

const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (isObj(v)) return String(v.label ?? v.text ?? v.message ?? v.title ?? '');
  return v === undefined || v === null ? '' : String(v);
};

function textList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map(textOf).map((s) => s.trim()).filter((s) => s !== '').slice(0, 12);
}

export function parseTrader(raw: unknown, now: number): DexTrader | null {
  if (!isObj(raw)) return null;
  const wallet = lc(textOf(pick(raw, 'wallet', 'address')));
  if (!isAddress(wallet)) return null;
  const best = isObj(raw.bestCoin) ? raw.bestCoin : null;
  const coins = isObj(raw.coins) ? raw.coins : null;
  const holdText = parseDurationMin(pick(raw, 'medianHold', 'medianHoldTime'));
  const holdNumber = parseNumber(pick(raw, 'medianHoldMin'));
  const agoMin = parseDurationMin(pick(raw, 'lastTrade', 'lastTradeAgo'));
  const rate = parseNumber(raw.winRatePct) ?? (() => {
    const fraction = parseNumber(raw.winRate);
    return fraction === null ? null : fraction <= 1 ? fraction * 100 : fraction;
  })();
  return {
    wallet,
    rank: textOf(raw.rank).slice(0, 80),
    style: textOf(raw.style).slice(0, 40),
    profitTakenUsd: parseNumber(pick(raw, 'profitTakenUsd', 'profitUsd')),
    allInUsd: parseNumber(pick(raw, 'allInUsd', 'profitAllInUsd')),
    winRatePct: rate,
    wins: parseNumber(raw.wins),
    losses: parseNumber(raw.losses),
    medianHoldMin: holdText ?? holdNumber,
    bestCoin: best
      ? {
          coin: textOf(pick(best, 'coin', 'symbol')).slice(0, 24),
          multiple: parseNumber(best.multiple),
          sharePct: parseNumber(pick(best, 'shareOfProfitPct', 'sharePct')),
        }
      : null,
    verdict: textOf(raw.verdict).slice(0, 80),
    cautions: textList(raw.cautions),
    roiPct: parseNumber(raw.roiPct),
    coinsTraded: parseNumber(coins?.traded),
    returned2x: parseNumber(coins?.returned2xOrMore),
    lastTradeAt: agoMin === null ? null : now - agoMin * 60_000,
  };
}

/** trader_report_card answers {wallet, verdict, rankings:[{period, rank, winRatePct}], reportCard:{...}}. */
export function parseReport(json: unknown, now: number): DexTrader | null {
  if (!isObj(json)) return null;
  const card = isObj(json.reportCard) ? json.reportCard : {};
  const merged: Record<string, unknown> = { ...json, ...card };
  if (!Array.isArray(card.cautions) && Array.isArray(json.cautions)) merged.cautions = json.cautions;
  if (json.verdict !== undefined && json.verdict !== null) merged.verdict = json.verdict;
  const trader = parseTrader(merged, now);
  if (!trader) return null;
  if (trader.winRatePct === null && Array.isArray(json.rankings)) {
    const row = json.rankings.find((r) => isObj(r) && parseNumber(r.winRatePct) !== null);
    if (row) trader.winRatePct = parseNumber(row.winRatePct);
  }
  return trader;
}

function firstArray(json: unknown, keys: string[], depth = 0): unknown[] {
  if (Array.isArray(json)) return json;
  if (!isObj(json) || depth > 1) return [];
  for (const key of keys) if (Array.isArray(json[key])) return json[key];
  for (const key of keys) {
    if (isObj(json[key])) {
      const inner = firstArray(json[key], keys, depth + 1);
      if (inner.length > 0) return inner;
    }
  }
  return [];
}

export function tradersFromRanking(json: unknown, now: number): DexTrader[] {
  const rows = firstArray(json, ['traders', 'results', 'wallets', 'items', 'data']);
  const seen = new Set<string>();
  const out: DexTrader[] = [];
  for (const row of rows) {
    const trader = parseTrader(row, now);
    if (trader && !seen.has(trader.wallet)) {
      seen.add(trader.wallet);
      out.push(trader);
    }
  }
  return out;
}

const ADDRESS = /0x[0-9a-fA-F]{40}/;
const TOKEN_LINK = /\/tokens\/bsc\/(0x[0-9a-fA-F]{40})/i;
const ADDRESS_KEYS = ['address', 'tokenAddress', 'token', 'contract', 'contractAddress', 'ca', 'id'];

function deepTokenLink(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') return TOKEN_LINK.exec(value)?.[1] ?? null;
  if (depth > 3) return null;
  const items = Array.isArray(value) ? value : isObj(value) ? Object.values(value) : [];
  for (const item of items) {
    const found = deepTokenLink(item, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The token contract of one smart-money coin. Nested lists (top buyers) hold wallet addresses and are never read as tokens. */
function coinAddress(coin: Record<string, any>): string | null {
  for (const key of ADDRESS_KEYS) {
    const raw = coin[key];
    const value = isObj(raw) ? pick(raw, 'address', 'contract', 'contractAddress', 'ca') : raw; // "token": { "address": "0x..." }
    if (typeof value === 'string') {
      const m = ADDRESS.exec(value);
      if (m) return lc(m[0]);
    }
  }
  const link = deepTokenLink(coin);
  return link ? lc(link) : null;
}

export function coinsFromSmartMoney(json: unknown): SmartCoin[] {
  const out: SmartCoin[] = [];
  const seen = new Set<string>();
  for (const coin of firstArray(json, ['coins', 'tokens', 'results', 'items', 'data'])) {
    if (!isObj(coin)) continue;
    const address = coinAddress(coin);
    if (!address || IGNORED_TOKENS.has(address) || seen.has(address)) continue;
    seen.add(address);
    out.push({ address, symbol: textOf(pick(coin, 'coin', 'symbol', 'name')).slice(0, 24), signal: textOf(coin.signal).slice(0, 24) });
  }
  return out;
}

/** The body is JSON, or a server-sent-events stream whose "data:" line holds the JSON-RPC message. */
export function parseRpcBody(text: string): unknown {
  const body = text.trim();
  if (body.startsWith('{') || body.startsWith('[')) {
    try {
      return JSON.parse(body);
    } catch {
      throw new Error('DexTrading: unreadable answer');
    }
  }
  let found: unknown;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    try {
      const parsed = JSON.parse(line.slice(5).trim());
      if (isObj(parsed) && ('result' in parsed || 'error' in parsed)) found = parsed;
    } catch {
      /* not a JSON line */
    }
  }
  if (found === undefined) throw new Error('DexTrading: unreadable answer');
  return found;
}

function jsonFromText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    /* the JSON may be wrapped in prose or a code fence */
  }
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      /* fall through */
    }
  }
  throw new Error('DexTrading: answer was not JSON');
}

/** Unwraps a JSON-RPC tools/call answer into the tool's own JSON payload. */
export function payloadOf(message: unknown): unknown {
  if (!isObj(message)) throw new Error('DexTrading: unexpected answer');
  if (isObj(message.error)) throw new Error(`DexTrading: ${String(message.error.message ?? 'error').slice(0, 160)}`);
  const result = message.result;
  if (!isObj(result)) throw new Error('DexTrading: empty result');
  const text = Array.isArray(result.content)
    ? result.content.filter((c: any) => isObj(c) && c.type === 'text' && typeof c.text === 'string').map((c: any) => c.text).join('\n')
    : '';
  if (result.isError === true) throw new Error(`DexTrading: ${(text || 'tool error').slice(0, 160)}`);
  if (isObj(result.structuredContent) && Object.keys(result.structuredContent).length > 0) return result.structuredContent;
  if (text === '') throw new Error('DexTrading: empty result');
  return jsonFromText(text);
}

export async function callTool(budget: Budget, name: string, args: Record<string, unknown>): Promise<unknown> {
  const body = await fetchJson<string>(budget, DEXTRADING_MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    timeoutMs: 20_000,
    cooldown: true,
    as: 'text',
  });
  return payloadOf(parseRpcBody(body));
}

/** The best BNB Chain traders to copy over a period, each with its report card. */
export async function copyTraders(budget: Budget, period: DexPeriod, limit: number, now: number): Promise<DexTrader[]> {
  const json = await callTool(budget, 'find_traders_to_copy', { chain: 'bsc', period, limit: Math.min(20, Math.max(1, Math.round(limit))) });
  return tradersFromRanking(json, now);
}

/** One wallet's report card; null when the answer has no readable card. */
export async function traderReport(budget: Budget, wallet: string, now: number): Promise<DexTrader | null> {
  return parseReport(await callTool(budget, 'trader_report_card', { wallet, chain: 'bsc' }), now);
}

/** Coins that proven BNB Chain wallets are buying now. */
export async function smartMoneyCoins(budget: Budget, limit = 15): Promise<{ coins: number; found: SmartCoin[] }> {
  const json = await callTool(budget, 'smart_money_buying_now', { chain: 'bsc', period: '24h', limit: Math.min(15, Math.max(1, Math.round(limit))) });
  return { coins: firstArray(json, ['coins', 'tokens', 'results', 'items', 'data']).length, found: coinsFromSmartMoney(json) };
}

export async function smartMoneyTokens(budget: Budget, limit = 15): Promise<string[]> {
  return (await smartMoneyCoins(budget, limit)).found.map((c) => c.address);
}
