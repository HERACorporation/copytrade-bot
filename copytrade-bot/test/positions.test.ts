import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FILTER_DEFAULTS, buildConfig } from '../src/config.ts';
import type { Filters } from '../src/config.ts';
import { Kv } from '../src/db.ts';
import { learnBnbUsd, limitReason, lostToday, boughtToday, recordBuy, recordClose } from '../src/core/ledger.ts';
import { PAPER_FRICTION, exitReason, simulatedResult } from '../src/core/positions.ts';
import type { ExitInput } from '../src/core/positions.ts';
import { parsePairs } from '../src/sources/dexscreener.ts';
import { WBNB } from '../src/chain/constants.ts';
import { DAY, HOUR, TOKEN, dexPair } from './helpers/fixtures.ts';
import { FakeD1 } from './helpers/d1.ts';

const f: Filters = { ...FILTER_DEFAULTS };
const NOW = 1_800_000_000_000;
const base: ExitInput = { entry: 1, peak: 1, price: 1, entryLiquidity: 100_000, liquidity: 100_000, openedAt: NOW - HOUR, leaderSold: 0, manual: false };

test('exit rules: nothing fires on a flat position', () => {
  assert.equal(exitReason(base, f, NOW), null);
});

test('exit rules: stop loss and take profit use the price ratio against the entry', () => {
  assert.equal(exitReason({ ...base, price: 0.7 }, f, NOW), 'stop_loss');
  assert.equal(exitReason({ ...base, price: 0.71 }, f, NOW), null);
  assert.equal(exitReason({ ...base, price: 2, peak: 2 }, f, NOW), 'take_profit');
  assert.equal(exitReason({ ...base, price: 1.99, peak: 1.99 }, { ...f, TRAIL_PCT: 0 }, NOW), null);
});

test('exit rules: trailing stop only arms after the activation gain', () => {
  // peak +40% (below the 50% activation) then a 30% drop from the peak: still no exit
  assert.equal(exitReason({ ...base, peak: 1.4, price: 1.0 }, f, NOW), null);
  // peak +80% then back down 25% from the peak
  assert.equal(exitReason({ ...base, peak: 1.8, price: 1.8 * 0.75 }, f, NOW), 'trailing');
  assert.equal(exitReason({ ...base, peak: 1.8, price: 1.8 * 0.8 }, f, NOW), null);
});

test('exit rules: copy-sell, liquidity drop, max hold and manual close', () => {
  assert.equal(exitReason({ ...base, leaderSold: 0.5 }, f, NOW), 'leader_sold');
  assert.equal(exitReason({ ...base, leaderSold: 0.49 }, f, NOW), null);
  assert.equal(exitReason({ ...base, liquidity: 45_000 }, f, NOW), 'liquidity_drop');
  assert.equal(exitReason({ ...base, liquidity: 55_000 }, f, NOW), null);
  assert.equal(exitReason({ ...base, openedAt: NOW - 25 * HOUR }, f, NOW), 'max_hold');
  assert.equal(exitReason({ ...base, manual: true }, f, NOW), 'manual');
});

test('exit rules: priority order and switching rules off with 0', () => {
  // manual beats everything, leader-sold beats stop loss
  assert.equal(exitReason({ ...base, manual: true, price: 0.1 }, f, NOW), 'manual');
  assert.equal(exitReason({ ...base, leaderSold: 1, price: 0.1 }, f, NOW), 'leader_sold');
  const off: Filters = { ...f, STOP_LOSS_PCT: 0, TAKE_PROFIT_PCT: 0, TRAIL_PCT: 0, COPY_SELL_PCT: 0, LIQUIDITY_DROP_EXIT_PCT: 0, MAX_HOLD_HOURS: 0 };
  assert.equal(exitReason({ ...base, price: 0.01, liquidity: 1, leaderSold: 1, openedAt: 0 }, off, NOW), null);
  // an unknown entry liquidity cannot trigger the liquidity rule
  assert.equal(exitReason({ ...base, entryLiquidity: null, liquidity: 1 }, f, NOW), null);
});

test('simulated round trip pays both token taxes and the DEX friction', () => {
  const p = { entry_price_usd: 1, buy_tax: 0, sell_tax: 0, size_bnb: 0.1 };
  const flat = simulatedResult(p, 1);
  assert.ok(Math.abs(flat.pnlPct - -PAPER_FRICTION * 100) < 1e-9);
  assert.ok(Math.abs(flat.proceedsBnb - 0.1 * (1 - PAPER_FRICTION)) < 1e-12);
  const doubled = simulatedResult({ ...p, buy_tax: 5, sell_tax: 5 }, 2);
  assert.ok(Math.abs(doubled.proceedsBnb - 0.1 * 2 * 0.95 * 0.95 * (1 - PAPER_FRICTION)) < 1e-12);
  assert.ok(Math.abs(doubled.pnlBnb - (doubled.proceedsBnb - 0.1)) < 1e-12);
  assert.ok(simulatedResult(p, 0).pnlPct < -99);
});

const ctxStub = (db = new FakeD1(), env: Record<string, string> = {}, now = NOW) => {
  const kv = new Kv(new Map());
  const cfg = buildConfig({ DB: db, ...env } as never, kv);
  return { kv, cfg, now } as never as Parameters<typeof limitReason>[0];
};

test('limits: open-position cap, daily buy cap and daily loss cap (separately for paper and live)', () => {
  const ctx = ctxStub(undefined, { MAX_OPEN_POSITIONS: '2', MAX_DAILY_BUY_BNB: '0.03', DAILY_LOSS_LIMIT_BNB: '0.02', BUY_AMOUNT_BNB: '0.01' });
  assert.equal(limitReason(ctx, 'live', 0), null);
  assert.match(limitReason(ctx, 'live', 2)!, /سقف پوزیشن/);
  recordBuy(ctx, 'live', 0.01);
  recordBuy(ctx, 'live', 0.01);
  assert.equal(limitReason(ctx, 'live', 0), null); // 0.02 + 0.01 = 0.03: exactly at the cap is allowed
  recordBuy(ctx, 'live', 0.01);
  assert.match(limitReason(ctx, 'live', 0)!, /خرید روزانه/);
  assert.equal(limitReason(ctx, 'paper', 0), null, 'paper counters are separate');
  assert.equal(boughtToday(ctx, 'live'), 0.03);
  recordClose(ctx, 'paper', 0.05);
  assert.equal(lostToday(ctx, 'paper'), 0, 'a profit is not a loss');
  recordClose(ctx, 'paper', -0.01);
  recordClose(ctx, 'paper', -0.01);
  assert.match(limitReason(ctx, 'paper', 0)!, /ضرر روزانه/);
});

test('BNB price is learned from WBNB pools and remembered', () => {
  const ctx = ctxStub();
  const m = parsePairs([dexPair({ priceUsd: 0.0003, priceNative: 0.0000005 })], [TOKEN]).get(TOKEN)!;
  assert.equal(Math.round(learnBnbUsd(ctx, [m])!), 600);
  assert.equal(Math.round(learnBnbUsd(ctx, [])!), 600, 'cached when there is no fresh sample');
  const stale = { ...ctx, now: NOW + 7 * HOUR } as typeof ctx;
  assert.equal(learnBnbUsd(stale, []), null, 'too old to trust');
  const notWbnb = { ...m, quoteAddress: '0x' + '1'.repeat(40) };
  const fresh = ctxStub();
  assert.equal(learnBnbUsd(fresh, [notWbnb]), null);
  assert.equal(WBNB.length, 42);
});

test('daily counters are pruned after a few days', () => {
  const kv = new Kv(new Map([['buy:paper:2020-01-01', '1'], ['buy:paper:2026-12-09', '2'], ['other', 'x']]));
  kv.pruneDays(Date.parse('2026-12-10T12:00:00Z'));
  assert.equal(kv.get('buy:paper:2020-01-01'), undefined);
  assert.equal(kv.get('buy:paper:2026-12-09'), '2');
  assert.equal(kv.get('other'), 'x');
  assert.ok(DAY > 0);
});
