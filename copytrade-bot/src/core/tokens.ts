import { all, placeholders, stmt } from '../db.ts';
import { makeDextools } from '../sources/dextools.ts';
import { checkSecurity, type SecurityResult } from '../sources/security.ts';
import type { D1Stmt, TokenMarket } from '../types.ts';
import { chunk } from '../util.ts';
import type { Ctx } from './ctx.ts';

export interface TokenRow {
  address: string;
  symbol: string | null;
  pair_address: string | null;
  decimals: number | null;
  source: string;
  first_seen_at: number;
  last_checked_at: number;
  status: string; // passed | rejected | signal
  reasons: string;
  sec_ok: number | null;
  sec_checked_at: number | null;
  sec_reasons: string;
  buy_tax: number | null;
  sell_tax: number | null;
  price_usd: number | null;
  liquidity_usd: number | null;
  change_h1: number | null;
  change_h24: number | null;
  pair_created_at: number | null;
  wallets_scanned_at: number | null;
}

export function parseJsonArray(text: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(text ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function loadTokens(ctx: Ctx, addresses: string[]): Promise<Map<string, TokenRow>> {
  const out = new Map<string, TokenRow>();
  for (const group of chunk([...new Set(addresses)], 90)) {
    const rows = await all<TokenRow>(ctx.db, `SELECT * FROM tokens WHERE address IN (${placeholders(group.length)})`, ...group);
    for (const row of rows) out.set(row.address, row);
  }
  return out;
}

export interface SecurityOutcome extends SecurityResult {
  cached: boolean;
  checkedAt: number; // when the answer was obtained (older than now for a cached verdict)
}

/** A security verdict that is still fresh enough to trust. */
export function cachedSecurity(row: TokenRow | undefined, ttlMin: number, now: number): SecurityOutcome | null {
  if (!row || row.sec_ok === null || row.sec_checked_at === null) return null;
  if (now - row.sec_checked_at > ttlMin * 60_000) return null;
  const ok = row.sec_ok === 1;
  return {
    status: ok ? 'ok' : 'rejected',
    cached: true,
    checkedAt: row.sec_checked_at,
    verdict: {
      ok,
      reasons: parseJsonArray(row.sec_reasons),
      warnings: [],
      buyTaxPct: row.buy_tax ?? 0,
      sellTaxPct: row.sell_tax ?? 0,
      creatorAddress: null,
    },
  };
}

/** Pools and the token itself are not real holders when the holder concentration is measured. */
export function poolSet(m: TokenMarket): Set<string> {
  return new Set([m.address, m.pairAddress, ...m.allPairs].filter(Boolean));
}

export async function securityFor(ctx: Ctx, m: TokenMarket, row: TokenRow | undefined): Promise<SecurityOutcome> {
  const cached = cachedSecurity(row, ctx.cfg.filters.TOKEN_RECHECK_MIN, ctx.now);
  if (cached) return cached;
  const dextools = makeDextools(ctx.env, ctx.budget, ctx.cfg.filters);
  const result = await checkSecurity(ctx.budget, m.address, ctx.cfg.filters, poolSet(m), dextools ? (a) => dextools.audit(a) : undefined);
  return { ...result, cached: false, checkedAt: ctx.now };
}

function securityColumns(out: SecurityOutcome): { ok: number; reasons: string; buy: number; sell: number } {
  return { ok: out.status === 'ok' ? 1 : 0, reasons: JSON.stringify(out.verdict.reasons), buy: out.verdict.buyTaxPct, sell: out.verdict.sellTaxPct };
}

/** Stores a fresh security verdict for a token that was seen through a signal (does not touch its stage-1 status). */
export function cacheSecurityStmt(ctx: Ctx, m: TokenMarket, out: SecurityOutcome, decimals: number | null): D1Stmt | null {
  if (out.cached || out.status === 'unavailable') return null;
  const sec = securityColumns(out);
  return stmt(
    ctx.db,
    `INSERT INTO tokens (address, symbol, pair_address, decimals, source, first_seen_at, last_checked_at, status, reasons,
                         sec_ok, sec_checked_at, sec_reasons, buy_tax, sell_tax, price_usd, liquidity_usd, change_h1, change_h24, pair_created_at)
     VALUES (?, ?, ?, ?, 'signal', ?, ?, 'signal', '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET
       symbol = excluded.symbol, pair_address = excluded.pair_address,
       decimals = COALESCE(excluded.decimals, tokens.decimals),
       sec_ok = excluded.sec_ok, sec_checked_at = excluded.sec_checked_at, sec_reasons = excluded.sec_reasons,
       buy_tax = excluded.buy_tax, sell_tax = excluded.sell_tax`,
    m.address, m.symbol, m.pairAddress, decimals, ctx.now, ctx.now, sec.ok, out.checkedAt, sec.reasons, sec.buy, sec.sell,
    m.priceUsd, m.liquidityUsd, m.change.h1, m.change.h24, m.pairCreatedAt,
  );
}

/** Stores the stage-1 verdict (market filters + security) of a discovered token. */
export function discoveryVerdictStmt(ctx: Ctx, m: TokenMarket, status: 'passed' | 'rejected', reasons: string[], out: SecurityOutcome): D1Stmt {
  const sec = securityColumns(out);
  return stmt(
    ctx.db,
    `INSERT INTO tokens (address, symbol, pair_address, decimals, source, first_seen_at, last_checked_at, status, reasons,
                         sec_ok, sec_checked_at, sec_reasons, buy_tax, sell_tax, price_usd, liquidity_usd, change_h1, change_h24, pair_created_at)
     VALUES (?, ?, ?, NULL, 'discovery', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET
       symbol = excluded.symbol, pair_address = excluded.pair_address, source = 'discovery',
       last_checked_at = excluded.last_checked_at, status = excluded.status, reasons = excluded.reasons,
       sec_ok = excluded.sec_ok, sec_checked_at = excluded.sec_checked_at, sec_reasons = excluded.sec_reasons,
       buy_tax = excluded.buy_tax, sell_tax = excluded.sell_tax,
       price_usd = excluded.price_usd, liquidity_usd = excluded.liquidity_usd,
       change_h1 = excluded.change_h1, change_h24 = excluded.change_h24, pair_created_at = excluded.pair_created_at`,
    m.address, m.symbol, m.pairAddress, ctx.now, ctx.now, status, JSON.stringify(reasons),
    sec.ok, out.checkedAt, sec.reasons, sec.buy, sec.sell,
    m.priceUsd, m.liquidityUsd, m.change.h1, m.change.h24, m.pairCreatedAt,
  );
}
