import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Rpc, RpcError } from '../src/chain/rpc.ts';
import { FILTER_DEFAULTS, buildConfig } from '../src/config.ts';
import { housekeeping } from '../src/core/housekeeping.ts';
import { maybeDailyReport } from '../src/core/report.ts';
import { runCycle } from '../src/core/jobs.ts';
import { Kv } from '../src/db.ts';
import { Budget, BudgetExceeded, HttpError, fetchJson } from '../src/http.ts';
import { CreditsExhausted, Mobula } from '../src/sources/mobula.ts';
import { evaluateAudit, makeDextools, tokensFromRanking } from '../src/sources/dextools.ts';
import { FakeD1 } from './helpers/d1.ts';
import { DAY, HOUR, TOKEN, WALLET, addr, goodTrades } from './helpers/fixtures.ts';
import { MockNet, jsonRpc, status } from './helpers/net.ts';
import { World, watchWallet } from './helpers/world.ts';

const NOW = Date.now();
let net: MockNet;
beforeEach(() => {
  net = new MockNet();
  net.install();
});
afterEach(() => net.restore());

// ------------------------------------------------------------------ http

test('fetchJson: retries once on 429 and 5xx, never on other 4xx, and counts every attempt in the budget', async () => {
  let calls = 0;
  net.on('flaky.test', () => (++calls === 1 ? status(503) : { ok: true }));
  const budget = new Budget(10);
  assert.deepEqual(await fetchJson(budget, 'https://flaky.test/x'), { ok: true });
  assert.equal(budget.used, 2);

  net.on('gone.test', status(404));
  const b2 = new Budget(10);
  await assert.rejects(() => fetchJson(b2, 'https://gone.test/x'), (e: Error) => e instanceof HttpError && (e as HttpError).status === 404);
  assert.equal(b2.used, 1, '404 is final');

  net.on('limited.test', status(429));
  const b3 = new Budget(10);
  await assert.rejects(() => fetchJson(b3, 'https://limited.test/x'), HttpError);
  assert.equal(b3.used, 1, 'a 429 without Retry-After is not retried: it would only burn requests');
});

test('fetchJson: errors name the host only (URLs can contain API keys), and the budget is a hard stop', async () => {
  net.on('secret.test', status(500));
  await assert.rejects(
    () => fetchJson(new Budget(5), 'https://secret.test/bot123:SECRET/sendMessage?key=abc'),
    (e: Error) => /secret\.test/.test(e.message) && !/SECRET|abc|123:/.test(e.message),
  );
  net.on('boom.test', () => {
    throw new TypeError('network down: https://boom.test/bot123:SECRET');
  });
  await assert.rejects(
    () => fetchJson(new Budget(5), 'https://boom.test/bot123:SECRET'),
    (e: Error) => !/SECRET/.test(e.message),
  );
  await assert.rejects(() => fetchJson(new Budget(0), 'https://secret.test/x'), BudgetExceeded);
});

// ------------------------------------------------------------------ rpc

test('Rpc: fails over to the next node, but a revert is an answer and is not retried elsewhere', async () => {
  net.on('a.test', status(502));
  net.on('b.test', jsonRpc({ eth_blockNumber: () => '0x10', eth_call: () => { throw new Error('execution reverted: nope'); } }));
  const rpc = new Rpc('https://a.test, https://b.test', new Budget(20));
  assert.equal(await rpc.blockNumber(), 16);
  const before = net.count('b.test');
  await assert.rejects(() => rpc.ethCall({ to: addr(1), data: '0x' }), (e: Error) => e instanceof RpcError && /revert/.test(e.message));
  assert.equal(net.count('b.test'), before + 1);
  assert.equal(net.count('a.test'), 2, 'a.test was asked once per call and nothing more');
});

test('Rpc.batch: failed entries come back as null, a node without batch support is skipped', async () => {
  net.on('plain.test', { jsonrpc: '2.0', id: 1, result: '0x1' }); // answers a batch with a single object
  net.on('good.test', jsonRpc({ eth_getCode: ([a]) => (a === addr(2) ? '0x60' : (() => { throw new Error('bad'); })()) }));
  const rpc = new Rpc('https://plain.test,https://good.test', new Budget(20));
  assert.deepEqual(await rpc.getCodes([addr(2), addr(3)]), ['0x60', null]);
  assert.deepEqual(await new Rpc('https://good.test', new Budget(5)).getCodes([]), []);
  await assert.rejects(() => new Rpc('', new Budget(5)).blockNumber(), /BSC_RPC_URL/);
});

// ------------------------------------------------------------------ mobula

const mobula = (kv: Kv, over: { cap?: number; budget?: Budget } = {}) =>
  new Mobula({ key: 'k', budget: over.budget ?? new Budget(50), kv, dailyCap: over.cap ?? 100, now: NOW });

test('Mobula: finds the working chain parameter name, remembers it, and charges credits only for answers', async () => {
  const seen: string[] = [];
  net.on('trader-positions', (call) => {
    const q = new URL(call.url).searchParams;
    seen.push(`${q.has('blockchain') ? 'B' : '-'}${q.has('chainId') ? 'C' : '-'}`);
    return q.has('chainId') && !q.has('blockchain') ? { data: [] } : status(400);
  });
  const kv = new Kv(new Map());
  const m = mobula(kv);
  await m.tokenTraders(TOKEN);
  assert.deepEqual(seen, ['BC', 'B-', '-C']);
  assert.equal(m.creditsUsed(), 1);
  seen.length = 0;
  await m.tokenTraders(TOKEN);
  assert.deepEqual(seen, ['-C'], 'goes straight to the remembered variant');
  assert.equal(m.creditsUsed(), 2);
  assert.equal(net.callsTo('trader-positions')[0]!.headers.authorization, 'k', 'raw key, no Bearer prefix');
});

test('Mobula: the daily credit cap stops requests before they are made', async () => {
  net.on('trader-positions', { data: [] });
  const kv = new Kv(new Map());
  const m = mobula(kv, { cap: 2 });
  await m.tokenTraders(TOKEN);
  await m.tokenTraders(TOKEN);
  await assert.rejects(() => m.tokenTraders(TOKEN), CreditsExhausted);
  assert.equal(net.count('trader-positions'), 2);
  assert.equal(m.creditsLeft(), 0);
});

test('Mobula.walletTrades: pages until a short page, reports when the history was cut off', async () => {
  const page = (n: number) => goodTrades(NOW, { count: 50 }).slice(0, n); // 100 rows when n = 100
  let served = 0;
  net.on('wallet/trades', () => ({ data: served++ < 2 ? page(100) : page(30) }));
  const complete = await mobula(new Kv(new Map())).walletTrades(WALLET, 90, 5);
  assert.equal(complete.pages, 3);
  assert.equal(complete.complete, true);
  assert.equal(complete.trades.length, 230);

  served = 0;
  const cut = await mobula(new Kv(new Map())).walletTrades(WALLET, 90, 2);
  assert.equal(cut.pages, 2);
  assert.equal(cut.complete, false);
  const first = new URL(net.callsTo('wallet/trades')[0]!.url).searchParams;
  assert.equal(first.get('wallet'), WALLET);
  assert.equal(first.get('order'), 'desc');
  assert.equal(first.get('offset'), '0');
});

// ------------------------------------------------------------------ dextools (optional source)

test('DEXTools adapter: parses defensively and sends the API key header', async () => {
  assert.deepEqual(tokensFromRanking({ data: [{ mainToken: { address: TOKEN } }, { mainToken: { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' }, sideToken: { address: addr(0x44) } }, {}, null] }), [TOKEN, addr(0x44)]);
  assert.deepEqual(tokensFromRanking('garbage'), []);
  const f = { ...FILTER_DEFAULTS };
  assert.deepEqual(evaluateAudit({ data: { isHoneypot: 'no', isOpenSource: 'yes', buyTax: { max: 2 } } }, f), []);
  assert.deepEqual(evaluateAudit({ data: { isHoneypot: 'yes', isMintable: true, sellTax: { max: 40 } } }, f).length, 3);
  assert.deepEqual(evaluateAudit(null, f), []);

  net.on('public-api.dextools.io', (call) => (call.url.includes('/audit') ? { data: { isHoneypot: 'yes' } } : { data: [{ mainToken: { address: TOKEN } }] }));
  assert.equal(makeDextools({ DB: new FakeD1() }, new Budget(5), f), null);
  const client = makeDextools({ DB: new FakeD1(), DEXTOOLS_API_KEY: 'dk', DEXTOOLS_PLAN: 'advanced' }, new Budget(10), f)!;
  assert.deepEqual(await client.rankings(), [TOKEN]);
  assert.deepEqual(await client.audit(TOKEN), ['honeypot (DEXTools)']);
  assert.match(net.calls[0]!.url, /public-api\.dextools\.io\/advanced\/v2\/ranking\/bsc\//);
  assert.equal(net.calls[0]!.headers['x-api-key'], 'dk');
});

test('with a DEXTools key the trending list is extended and a DEXTools audit failure rejects the token', async () => {
  net.restore();
  const w = new World(NOW, { DEXTOOLS_API_KEY: 'dk' }).install();
  try {
    w.net.on('public-api.dextools.io', (call) => (call.url.includes('/audit') ? { data: { isHoneypot: 'yes' } } : { data: [] }));
    await runCycle(w.env, NOW);
    assert.equal(w.db.row<any>(`SELECT status FROM tokens WHERE address = ?`, TOKEN)!.status, 'rejected');
    assert.match(w.db.row<any>(`SELECT reasons FROM tokens WHERE address = ?`, TOKEN)!.reasons, /DEXTools/);
  } finally {
    w.restore();
  }
});

// ------------------------------------------------------------------ housekeeping and reports

test('housekeeping removes old rows, keeps live ones, and runs at most once an hour', async () => {
  const w = new World(NOW);
  const db = w.db;
  const old = NOW - 100 * DAY;
  db.exec(`
    INSERT INTO tokens (address, source, first_seen_at, last_checked_at, status) VALUES
      ('0xold-rejected', 'discovery', ${old}, ${NOW - 8 * DAY}, 'rejected'),
      ('0xnew-rejected', 'discovery', ${NOW}, ${NOW - DAY}, 'rejected'),
      ('0xold-passed', 'discovery', ${old}, ${NOW - 61 * DAY}, 'passed'),
      ('0xnew-passed', 'discovery', ${NOW}, ${NOW - 2 * DAY}, 'passed');
    INSERT INTO signals (wallet, token, tx_hash, block, bought_at, leader_amount, state, created_at) VALUES
      ('0xw', '0xt', '0x1', 1, ${old}, '1', 'passed', ${NOW - 15 * DAY}),
      ('0xw', '0xt', '0x2', 1, ${NOW}, '1', 'passed', ${NOW - DAY}),
      ('0xw', '0xt', '0x3', 1, ${old}, '1', 'pending', ${NOW - 3 * DAY}),
      ('0xw', '0xt', '0x4', 1, ${NOW}, '1', 'pending', ${NOW - 60_000});
    INSERT INTO wallets (address, status, added_at, analyzed_at) VALUES
      ('0xrej-old', 'rejected', ${old}, ${NOW - 31 * DAY}), ('0xrej-new', 'rejected', ${old}, ${NOW - DAY}),
      ('0xwatch', 'watching', ${old}, ${NOW - 40 * DAY}), ('0xremoved', 'removed', ${old}, NULL);
    INSERT INTO positions (token, leader, mode, status, entry_price_usd, peak_price_usd, last_price_usd, size_bnb, opened_at, closed_at) VALUES
      ('0xa', '0xw', 'paper', 'closed', 1, 1, 1, 0.01, ${old}, ${NOW - 91 * DAY}),
      ('0xb', '0xw', 'paper', 'closed', 1, 1, 1, 0.01, ${old}, ${NOW - 5 * DAY}),
      ('0xc', '0xw', 'paper', 'open', 1, 1, 1, 0.01, ${old}, NULL);
  `);
  const kv = new Kv(new Map());
  const ctx = { db: db as never, kv, now: NOW } as unknown as Parameters<typeof housekeeping>[0];
  await housekeeping(ctx);
  const names = (sql: string): string[] => db.rows<{ k: string }>(sql).map((r) => r.k).sort();
  assert.deepEqual(names(`SELECT address AS k FROM tokens`), ['0xnew-passed', '0xnew-rejected']);
  assert.deepEqual(names(`SELECT tx_hash AS k FROM signals`), ['0x2', '0x4']);
  assert.deepEqual(names(`SELECT address AS k FROM wallets`), ['0xrej-new', '0xremoved', '0xwatch']);
  assert.deepEqual(names(`SELECT token AS k FROM positions`), ['0xb', '0xc']);
  db.exec(`INSERT INTO signals (wallet, token, tx_hash, block, bought_at, leader_amount, state, created_at) VALUES ('0xw', '0xt', '0x5', 1, 1, '1', 'passed', 1)`);
  await housekeeping(ctx);
  assert.equal(db.rows(`SELECT * FROM signals WHERE tx_hash = '0x5'`).length, 1, 'second call within the hour does nothing');
  assert.ok(HOUR > 0);
});

test('periodic report: silent without news, one report when something happened, heartbeat only every 6 hours', async () => {
  const w = new World(NOW).install();
  try {
    await runCycle(w.env, NOW); // news: new wallet and token
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0]!.text, /گزارش/);
    assert.match(w.sent[0]!.text, /واچ‌لیست: <b>1<\/b>/);
    w.clearTelegram();
    await runCycle(w.env, NOW + 10 * 60_000);
    await runCycle(w.env, NOW + 20 * 60_000);
    assert.equal(w.sent.length, 0, 'nothing open, nothing new: silence');
    await runCycle(w.env, NOW + 7 * HOUR);
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0]!.text, /💓/);
  } finally {
    w.restore();
  }
});

test('open positions appear in every 10-minute report with their profit or loss', async () => {
  const w = new World(NOW).install();
  try {
    watchWallet(w.db, WALLET, NOW);
    const { runMonitor } = await import('../src/core/jobs.ts');
    w.head = 1000;
    await runMonitor(w.env, NOW);
    w.head = 1006;
    w.leaderBuys(1, 1004);
    await runMonitor(w.env, NOW + 60_000);
    w.clearTelegram();
    w.setPrice(0.00036);
    await runMonitor(w.env, NOW + 2 * 60_000);
    await runCycle(w.env, NOW + 10 * 60_000);
    const report = w.sent.map((m) => m.text).find((t) => t.includes('گزارش'))!;
    assert.ok(report, w.telegramText);
    assert.match(report, /MEME/);
    assert.match(report, /\+\d+\.\d%/);
    assert.match(report, /شبیه‌سازی/);
  } finally {
    w.restore();
  }
});

test('daily report: sent once per local day at the configured hour, with the 24-hour numbers', async () => {
  const w = new World(NOW);
  const kv = new Kv(new Map());
  const cfg = buildConfig(w.env, kv);
  // 09:30 Tehran = 06:00 UTC
  const nineLocal = Date.UTC(2026, 11, 10, 6, 0, 0);
  const sent: string[] = [];
  const ctx = { db: w.db as never, kv, cfg, env: w.env, now: nineLocal, out: { push: (t: string) => sent.push(t) } } as unknown as Parameters<typeof maybeDailyReport>[0];
  w.db.exec(`INSERT INTO positions (token, symbol, leader, mode, status, entry_price_usd, peak_price_usd, last_price_usd, size_bnb, opened_at, closed_at, pnl_pct, pnl_bnb, close_reason)
    VALUES ('0xa', 'WIN', '0xw', 'paper', 'closed', 1, 1, 1, 0.01, ${nineLocal - 5 * HOUR}, ${nineLocal - HOUR}, 80, 0.008, 'take_profit'),
           ('0xb', 'LOSE', '0xw', 'paper', 'closed', 1, 1, 1, 0.01, ${nineLocal - 5 * HOUR}, ${nineLocal - 2 * HOUR}, -30, -0.003, 'stop_loss')`);
  await maybeDailyReport(ctx);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /گزارش روزانه/);
  assert.match(sent[0]!, /2 بسته‌شده · 1 سودده/);
  assert.match(sent[0]!, /WIN/);
  assert.match(sent[0]!, /LOSE/);
  await maybeDailyReport(ctx);
  assert.equal(sent.length, 1, 'once per day');
  await maybeDailyReport({ ...ctx, now: nineLocal + 3 * HOUR } as typeof ctx);
  assert.equal(sent.length, 1, 'only at the configured hour');
  await maybeDailyReport({ ...ctx, now: nineLocal + DAY } as typeof ctx);
  assert.equal(sent.length, 2, 'the next day it is sent again');
});
