import { all, stmt } from '../db.ts';
import { BudgetExceeded, RateLimited } from '../http.ts';
import { copyTraders, traderReport, type DexTrader } from '../sources/dextrading.ts';
import type { D1Stmt } from '../types.ts';
import { DAY_MS, errMsg } from '../util.ts';
import { note, type Ctx } from './ctx.ts';
import { closedCoins, hasMetrics, judgeCard } from './dexScore.ts';
import { msgDexWalletAdded, msgWalletDropped } from './messages.ts';
import type { WalletVerdict } from './walletScore.ts';

export interface DexSyncResult {
  ranked: number; // traders read from the DexTrading ranking this cycle
  added: number;
  rejected: number;
  dropped: number;
  rechecked: number; // report-card re-checks of watched wallets
}

interface Row {
  address: string;
  status: string;
  source: string;
  score: number;
  attempts: number;
  analyzed_at: number | null;
}

/** Saves a card's numbers. A wallet that is paused, removed or added by hand is never overwritten (see the WHERE clause). */
function upsertStmt(ctx: Ctx, card: DexTrader, status: string, score: number, reasons: string[]): D1Stmt {
  return stmt(
    ctx.db,
    `INSERT INTO wallets (address, status, source, score, win_rate, realized_pnl_usd, roi, closed_tokens, big_wins, median_hold_min,
                          reasons, priority, added_at, analyzed_at, next_check_at)
     VALUES (?, ?, 'dextrading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(address) DO UPDATE SET
       status = excluded.status, source = 'dextrading', score = excluded.score, win_rate = excluded.win_rate,
       realized_pnl_usd = excluded.realized_pnl_usd, roi = excluded.roi, closed_tokens = excluded.closed_tokens,
       big_wins = excluded.big_wins, median_hold_min = excluded.median_hold_min, reasons = excluded.reasons,
       priority = excluded.priority, analyzed_at = excluded.analyzed_at, attempts = 0, next_check_at = 0
     WHERE wallets.status IN ('rejected', 'queued') OR (wallets.status = 'watching' AND wallets.source = 'dextrading')`,
    card.wallet,
    status,
    score,
    card.winRatePct === null ? null : card.winRatePct / 100,
    card.profitTakenUsd,
    card.roiPct === null ? null : card.roiPct / 100,
    closedCoins(card),
    card.returned2x,
    card.medianHoldMin,
    JSON.stringify(reasons),
    score,
    ctx.now,
    ctx.now,
  );
}

/**
 * Stage 2 through DexTrading. Reads the ranked BNB Chain traders (once per DT_RANK_EVERY_MIN), judges every report card
 * with its own fields, and puts the good ones on the watchlist. Watched wallets that are no longer ranked get a
 * report-card re-check now and then. A wallet is dropped only after two failing checks in a row, and never because the
 * card could not be read.
 */
export async function syncDexWallets(ctx: Ctx): Promise<DexSyncResult> {
  const f = ctx.cfg.filters;
  const result: DexSyncResult = { ranked: 0, added: 0, rejected: 0, dropped: 0, rechecked: 0 };
  if (f.DT_ENABLED <= 0) return result;

  const rows = await all<Row>(
    ctx.db,
    `SELECT address, status, source, score, attempts, analyzed_at FROM wallets
     WHERE status IN ('watching', 'paused', 'removed', 'queued') OR analyzed_at > ?`,
    ctx.now - DAY_MS,
  );
  const byAddress = new Map(rows.map((r) => [r.address, r]));
  const watched = rows.filter((r) => r.status === 'watching').map((r) => ({ address: r.address, score: r.score, source: r.source }));
  const statements: D1Stmt[] = [];
  const seen = new Set<string>();

  /** A card of a wallet that is already watched (from DexTrading): refresh it, or count a strike against it. */
  const reviewWatched = (row: Row, card: DexTrader, verdict: WalletVerdict): void => {
    if (verdict.ok) {
      statements.push(upsertStmt(ctx, card, 'watching', verdict.score, []));
      const w = watched.find((x) => x.address === row.address);
      if (w) w.score = verdict.score;
    } else if (row.attempts + 1 >= 2) {
      statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, verdict.reasons));
      const at = watched.findIndex((x) => x.address === row.address);
      if (at >= 0) watched.splice(at, 1);
      ctx.out.push(msgWalletDropped(row.address, row.score, verdict.reasons));
      result.dropped += 1;
    } else {
      statements.push(stmt(ctx.db, 'UPDATE wallets SET attempts = attempts + 1, analyzed_at = ? WHERE address = ?', ctx.now, row.address));
    }
  };

  const rankDue = ctx.now - ctx.kv.num('dt:rank:at', 0) >= f.DT_RANK_EVERY_MIN * 60_000;
  if (rankDue && ctx.budget.remaining >= 2) {
    let cards: DexTrader[] = [];
    try {
      cards = await copyTraders(ctx.budget, f.DT_PERIOD_DAYS <= 7 ? '7d' : '30d', f.DT_TRADERS_LIMIT, ctx.now);
      ctx.kv.set('dt:rank:at', String(ctx.now));
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      note(ctx, `DexTrading ranking: ${errMsg(error)}`);
    }
    result.ranked = cards.length;
    if (cards.length > 0 && cards.every((c) => !hasMetrics(c))) note(ctx, 'DexTrading: the cards had no readable win rate and profit (did the format change? try /selftest)');

    const judged = cards.map((card) => ({ card, verdict: judgeCard(card, f, ctx.now) })).sort((a, b) => b.verdict.score - a.verdict.score);
    for (const { card, verdict } of judged) {
      seen.add(card.wallet);
      const row = byAddress.get(card.wallet);
      if (row && row.status !== 'queued' && !(row.status === 'watching' && row.source === 'dextrading')) continue; // paused, removed, manual, Mobula, or judged lately
      if (row?.status === 'watching') {
        reviewWatched(row, card, verdict);
        continue;
      }
      if (!verdict.ok) {
        statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, verdict.reasons));
        result.rejected += 1;
        continue;
      }
      const full = f.MAX_WATCHED_WALLETS > 0 && watched.length >= f.MAX_WATCHED_WALLETS;
      if (!full) {
        statements.push(upsertStmt(ctx, card, 'watching', verdict.score, []));
        watched.push({ address: card.wallet, score: verdict.score, source: 'dextrading' });
        ctx.out.push(msgDexWalletAdded(card, verdict.score));
        result.added += 1;
        continue;
      }
      const weakest = watched.filter((w) => w.source === 'discovery' || w.source === 'dextrading').sort((a, b) => a.score - b.score)[0];
      if (weakest && verdict.score >= weakest.score + 5) {
        const why = [`replaced by a better wallet (${verdict.score} vs ${weakest.score})`];
        statements.push(
          stmt(ctx.db, `UPDATE wallets SET status = 'rejected', reasons = ?, analyzed_at = ? WHERE address = ?`, JSON.stringify(why), ctx.now, weakest.address),
          upsertStmt(ctx, card, 'watching', verdict.score, []),
        );
        watched.splice(watched.indexOf(weakest), 1, { address: card.wallet, score: verdict.score, source: 'dextrading' });
        ctx.out.push(msgWalletDropped(weakest.address, weakest.score, why));
        ctx.out.push(msgDexWalletAdded(card, verdict.score));
        result.added += 1;
        result.dropped += 1;
      } else {
        statements.push(upsertStmt(ctx, card, 'rejected', verdict.score, [`watchlist is full (score ${verdict.score})`]));
        result.rejected += 1;
      }
    }
  }

  // Watched DexTrading wallets that the latest ranking did not show: ask for their report card now and then.
  const stale = rows
    .filter((r) => r.status === 'watching' && r.source === 'dextrading' && !seen.has(r.address) && (r.analyzed_at ?? 0) < ctx.now - f.REEVAL_HOURS * 3_600_000)
    .sort((a, b) => (a.analyzed_at ?? 0) - (b.analyzed_at ?? 0))
    .slice(0, Math.max(0, f.DT_RECHECK_PER_CYCLE));
  for (const row of stale) {
    if (ctx.budget.remaining < 3) break;
    let card: DexTrader | null;
    try {
      card = await traderReport(ctx.budget, row.address, ctx.now);
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      note(ctx, `DexTrading card ${row.address.slice(0, 8)}: ${errMsg(error)}`);
      if (error instanceof RateLimited) break;
      continue;
    }
    result.rechecked += 1;
    if (!card || !hasMetrics(card)) {
      // an unreadable card never removes a wallet; look again after the next interval
      statements.push(stmt(ctx.db, 'UPDATE wallets SET analyzed_at = ? WHERE address = ?', ctx.now, row.address));
      note(ctx, `DexTrading card ${row.address.slice(0, 8)}: no readable win rate/profit, kept`);
      continue;
    }
    reviewWatched(row, card, judgeCard(card, f, ctx.now));
  }

  if (statements.length > 0) await ctx.db.batch(statements);
  return result;
}
