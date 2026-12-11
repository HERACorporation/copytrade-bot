import { all, stmt } from '../db.ts';
import { BudgetExceeded } from '../http.ts';
import { cardObjections, copyTraders, metricsFromCard, traderReport, type DexTrader } from '../sources/dextrading.ts';
import { CreditsExhausted, Mobula, type Trader } from '../sources/mobula.ts';
import type { D1Stmt, WalletMetrics } from '../types.ts';
import { DAY_MS, errMsg } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { msgWalletAdded, msgWalletDropped } from './messages.ts';
import { computeWalletMetrics } from './walletMetrics.ts';
import { applyDexPartial, judgeWallet, selectCandidates, type Candidate } from './walletScore.ts';

export function makeMobula(ctx: Ctx): Mobula | null {
  const key = ctx.env.MOBULA_API_KEY;
  if (!key) return null;
  return new Mobula({ key, budget: ctx.budget, kv: ctx.kv, dailyCap: ctx.cfg.filters.MOBULA_DAILY_CREDITS, now: ctx.now });
}

function queueWalletStmt(ctx: Ctx, c: Candidate, source: string): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO wallets (address, status, source, priority, funded_at, added_at, next_check_at)
     VALUES (?, 'queued', ?, ?, ?, ?, 0)
     ON CONFLICT(address) DO UPDATE SET
       status = 'queued', priority = excluded.priority, attempts = 0, next_check_at = 0,
       funded_at = COALESCE(excluded.funded_at, wallets.funded_at)
     WHERE wallets.status = 'rejected'`,
    c.trader.wallet,
    source,
    c.priority,
    c.trader.fundedAt,
    ctx.now,
  );
}

function hitStmt(ctx: Ctx, token: string, t: Trader): D1Stmt {
  return stmt(
    ctx.db,
    'INSERT OR REPLACE INTO wallet_hits (wallet, token, pnl_usd, first_trade_at, seen_at) VALUES (?, ?, ?, ?, ?)',
    t.wallet,
    token,
    t.realizedPnlUsd,
    t.firstTradeAt,
    ctx.now,
  );
}

/**
 * Stage 2a. For every token that passed stage 1 and was not scanned yet, reads its traders and queues the
 * profitable, non-sniper, non-whale wallets for a full history check.
 */
export async function queueWalletsFromTokens(ctx: Ctx, mobula: Mobula): Promise<{ scanned: number; queued: number }> {
  const f = ctx.cfg.filters;
  const tokens = await all<{ address: string; symbol: string | null; pair_address: string | null }>(
    ctx.db,
    `SELECT address, symbol, pair_address FROM tokens
     WHERE status = 'passed' AND source = 'discovery' AND wallets_scanned_at IS NULL
     ORDER BY last_checked_at DESC LIMIT ?`,
    Math.max(1, f.MAX_TOKENS_PER_CYCLE),
  );
  if (tokens.length === 0) return { scanned: 0, queued: 0 };

  const knownRows = await all<{ address: string }>(
    ctx.db,
    `SELECT address FROM wallets
     WHERE status IN ('queued', 'watching', 'paused', 'removed') OR (status = 'rejected' AND analyzed_at > ?)`,
    ctx.now - 7 * DAY_MS,
  );
  const known = new Set(knownRows.map((r) => r.address));
  const statements: D1Stmt[] = [];
  let scanned = 0;
  let queued = 0;

  for (const token of tokens) {
    if (ctx.budget.remaining < 2 || mobula.creditsLeft() < 1) break;
    let traders: Trader[];
    try {
      traders = await mobula.tokenTraders(token.address, undefined, 500);
    } catch (error) {
      if (error instanceof CreditsExhausted || error instanceof BudgetExceeded) break;
      note(ctx, `Mobula traders of ${token.symbol ?? token.address}: ${errMsg(error)}`);
      continue;
    }
    scanned += 1;
    const exclude = new Set([token.address, token.pair_address ?? '']);
    for (const c of selectCandidates(traders, f, exclude, known)) {
      known.add(c.trader.wallet);
      statements.push(queueWalletStmt(ctx, c, 'discovery'), hitStmt(ctx, token.address, c.trader));
      queued += 1;
    }
    statements.push(stmt(ctx.db, 'UPDATE tokens SET wallets_scanned_at = ? WHERE address = ?', ctx.now, token.address));
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return { scanned, queued };
}

function traderFromCard(card: DexTrader): Trader {
  return {
    wallet: card.wallet,
    realizedPnlUsd: card.allInUsd || card.profitTakenUsd,
    unrealizedPnlUsd: 0,
    buys: 1,
    sells: 1,
    volumeBuyUsd: 0,
    volumeSellUsd: 0,
    avgBuyPriceUsd: 0,
    firstTradeAt: null,
    lastTradeAt: card.lastTradeAt,
    fundedAt: null,
    labels: [],
    percentOfSupply: 0,
    tokenAmountUsd: 0,
  };
}

/** Stage 2a without Mobula: queue DexTrading's ranked copy-traders for a report-card check. */
export async function queueWalletsFromDex(ctx: Ctx): Promise<{ scanned: number; queued: number }> {
  const f = ctx.cfg.filters;
  const ranked: DexTrader[] = [];
  const settled = await Promise.allSettled([copyTraders(ctx.budget, '7d', ctx.now), copyTraders(ctx.budget, '30d', ctx.now)]);
  settled.forEach((item, i) => {
    if (item.status === 'fulfilled') ranked.push(...item.value);
    else note(ctx, `DexTrading ${i === 0 ? '7d' : '30d'}: ${errMsg(item.reason)}`);
  });
  if (ranked.length === 0) return { scanned: 0, queued: 0 };

  const knownRows = await all<{ address: string }>(
    ctx.db,
    `SELECT address FROM wallets
     WHERE status IN ('queued', 'watching', 'paused', 'removed') OR (status = 'rejected' AND analyzed_at > ?)`,
    ctx.now - 7 * DAY_MS,
  );
  const known = new Set(knownRows.map((r) => r.address));
  const candidates = selectCandidates(ranked.map(traderFromCard), f, new Set(), known);
  const statements = candidates.map((c) => queueWalletStmt(ctx, c, 'dextrading'));
  if (statements.length > 0) await ctx.db.batch(statements);
  return { scanned: ranked.length, queued: statements.length };
}

interface LoadedWallet {
  metrics: WalletMetrics;
  extraReasons: string[];
  partial: boolean;
}

export interface WalletFeed {
  name: string;
  cost: number;
  ready(): boolean;
  load(address: string, fundedAt: number | null): Promise<LoadedWallet>;
}

export function mobulaFeed(ctx: Ctx, mobula: Mobula): WalletFeed {
  const pages = Math.max(1, ctx.cfg.filters.WALLET_MAX_PAGES);
  return {
    name: 'Mobula',
    cost: pages,
    ready: () => mobula.creditsLeft() >= pages,
    load: async (address, fundedAt) => {
      const fetched = await mobula.walletTrades(address, ctx.cfg.filters.WALLET_HISTORY_DAYS, pages);
      return { metrics: computeWalletMetrics(fetched.trades, ctx.now, fundedAt), extraReasons: [], partial: false };
    },
  };
}

export function dexFeed(ctx: Ctx): WalletFeed {
  return {
    name: 'DexTrading',
    cost: 1,
    ready: () => true,
    load: async (address) => {
      const card = await traderReport(ctx.budget, address, ctx.now);
      return { metrics: metricsFromCard(card), extraReasons: cardObjections(card), partial: true };
    },
  };
}

interface WalletRow {
  address: string;
  status: string;
  source: string;
  score: number;
  funded_at: number | null;
  attempts: number;
}

interface Watched {
  address: string;
  score: number;
  source: string;
}

export interface AnalysisResult {
  analyzed: number;
  added: number;
  dropped: number;
  rejected: number;
  deferred: number;
}

function saveStmt(ctx: Ctx, address: string, status: string, score: number, m: WalletMetrics, reasons: string[]): D1Stmt {
  return stmt(
    ctx.db,
    `UPDATE wallets SET status = ?, score = ?, win_rate = ?, realized_pnl_usd = ?, roi = ?, closed_tokens = ?, big_wins = ?,
       active_days = ?, profitable_day_ratio = ?, win_streak = ?, median_hold_min = ?, wallet_age_days = ?,
       reasons = ?, analyzed_at = ?, attempts = 0, next_check_at = 0
     WHERE address = ?`,
    status, score, m.winRate, m.realizedPnlUsd, m.roi, m.closedTokens, m.bigWins, m.activeDays, m.profitableDayRatio,
    m.winStreak, m.medianHoldMin, m.walletAgeDays, JSON.stringify(reasons), ctx.now, address,
  );
}

/**
 * Stage 2b. Loads queued wallets (and re-checks watched ones now and then) from Mobula history
 * or a DexTrading report card, then moves them onto or off the watchlist.
 */
export async function analyzeWallets(ctx: Ctx, feed: WalletFeed): Promise<AnalysisResult> {
  const f = ctx.cfg.filters;
  const result: AnalysisResult = { analyzed: 0, added: 0, dropped: 0, rejected: 0, deferred: 0 };
  const rows = await all<WalletRow>(
    ctx.db,
    `SELECT address, status, source, score, funded_at, attempts FROM wallets
     WHERE (status = 'queued' AND next_check_at <= ?)
        OR (status = 'watching' AND source IN ('discovery', 'dextrading') AND (analyzed_at IS NULL OR analyzed_at < ?))
     ORDER BY (status = 'queued') DESC, priority DESC LIMIT ?`,
    ctx.now,
    ctx.now - f.REEVAL_HOURS * 3_600_000,
    Math.max(1, f.MAX_WALLETS_PER_CYCLE),
  );
  if (rows.length === 0) return result;

  const watched: Watched[] = await all<Watched>(ctx.db, `SELECT address, score, source FROM wallets WHERE status = 'watching'`);
  const statements: D1Stmt[] = [];

  for (const row of rows) {
    if (ctx.budget.remaining < feed.cost || !feed.ready()) {
      result.deferred += 1;
      continue;
    }
    let loaded: LoadedWallet;
    try {
      loaded = await feed.load(row.address, row.funded_at);
    } catch (error) {
      if (error instanceof CreditsExhausted || error instanceof BudgetExceeded) {
        result.deferred += 1;
        break;
      }
      const attempts = row.attempts + 1;
      note(ctx, `${feed.name} trades of ${row.address.slice(0, 8)}: ${errMsg(error)}`);
      if (row.status === 'watching') continue; // keep it, try again at the next re-check
      if (attempts >= 3) {
        statements.push(
          stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ?, attempts = ? WHERE address = ?`,
            JSON.stringify([`could not load trades (${errMsg(error)})`]), ctx.now, attempts, row.address),
        );
        result.rejected += 1;
      } else {
        statements.push(
          stmt(ctx.db, 'UPDATE wallets SET attempts = ?, next_check_at = ? WHERE address = ?', attempts, ctx.now + attempts * 30 * 60_000, row.address),
        );
      }
      continue;
    }

    result.analyzed += 1;
    const metrics = loaded.metrics;
    const verdict = loaded.partial ? applyDexPartial(judgeWallet(metrics, f, ctx.now), metrics.closedTokens, f) : judgeWallet(metrics, f, ctx.now);
    verdict.reasons.push(...loaded.extraReasons);
    verdict.ok = verdict.reasons.length === 0;

    if (verdict.ok) {
      if (row.status === 'watching') {
        statements.push(saveStmt(ctx, row.address, 'watching', verdict.score, metrics, []));
        const w = watched.find((x) => x.address === row.address);
        if (w) w.score = verdict.score;
        continue;
      }
      const full = f.MAX_WATCHED_WALLETS > 0 && watched.length >= f.MAX_WATCHED_WALLETS;
      if (!full) {
        statements.push(saveStmt(ctx, row.address, 'watching', verdict.score, metrics, []));
        watched.push({ address: row.address, score: verdict.score, source: row.source });
        ctx.out.push(msgWalletAdded(row.address, verdict.score, metrics));
        result.added += 1;
        continue;
      }
      const weakest = watched.filter((w) => w.source === 'discovery' || w.source === 'dextrading').sort((a, b) => a.score - b.score)[0];
      if (weakest && verdict.score >= weakest.score + 5) {
        statements.push(
          stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ? WHERE address = ?`,
            JSON.stringify([`replaced by a better wallet (${verdict.score} vs ${weakest.score})`]), ctx.now, weakest.address),
          saveStmt(ctx, row.address, 'watching', verdict.score, metrics, []),
        );
        watched.splice(watched.indexOf(weakest), 1, { address: row.address, score: verdict.score, source: row.source });
        ctx.out.push(msgWalletDropped(weakest.address, weakest.score, [`replaced by a better wallet (${verdict.score})`]));
        ctx.out.push(msgWalletAdded(row.address, verdict.score, metrics));
        result.added += 1;
        result.dropped += 1;
        continue;
      }
      statements.push(saveStmt(ctx, row.address, 'rejected', verdict.score, metrics, [`watchlist is full (score ${verdict.score})`]));
      result.rejected += 1;
      continue;
    }

    statements.push(saveStmt(ctx, row.address, 'rejected', verdict.score, metrics, verdict.reasons));
    if (row.status === 'watching') {
      watched.splice(watched.findIndex((w) => w.address === row.address), 1);
      ctx.out.push(msgWalletDropped(row.address, row.score, verdict.reasons));
      result.dropped += 1;
    } else {
      result.rejected += 1;
    }
  }
  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}
