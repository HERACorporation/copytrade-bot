import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FILTER_DEFAULTS, buildConfig, isFilterKey, parseOverrides, resetOverrides, saveOverride } from '../src/config.ts';
import { CountingDb, Kv, acquireLock, all, exec, one, releaseLock } from '../src/db.ts';
import { Budget, BudgetExceeded } from '../src/http.ts';
import { Outbox } from '../src/telegram/outbox.ts';
import { FakeD1 } from './helpers/d1.ts';
import { World } from './helpers/world.ts';

test('the migration creates every table the bot uses', () => {
  const db = new FakeD1();
  const tables = db.rows<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).map((r) => r.name);
  for (const t of ['kv', 'locks', 'tokens', 'wallets', 'wallet_hits', 'signals', 'positions']) assert.ok(tables.includes(t), `table ${t}`);
});

test('only one active position per token is possible (partial unique index)', async () => {
  const db = new FakeD1();
  const insert = (status: string) =>
    exec(db, `INSERT INTO positions (token, leader, mode, status, entry_price_usd, peak_price_usd, last_price_usd, size_bnb, opened_at) VALUES ('0xt', '0xw', 'paper', ?, 1, 1, 1, 0.01, 1)`, status);
  await insert('open');
  await assert.rejects(() => insert('open'));
  await assert.rejects(() => insert('opening'));
  await exec(db, `UPDATE positions SET status = 'closed'`);
  await insert('open'); // allowed again once the first one is closed
  await insert('closed'); // any number of closed rows
  assert.equal(db.rows('SELECT * FROM positions').length, 3);
});

test('Kv: loads once, flushes only what changed, supports delete and unchanged writes', async () => {
  const db = new FakeD1();
  await exec(db, `INSERT INTO kv (key, value, updated_at) VALUES ('a', '1', 0), ('b', '2', 0)`);
  const kv = await Kv.load(db);
  assert.equal(kv.get('a'), '1');
  assert.equal(kv.num('a'), 1);
  assert.equal(kv.num('missing', 7), 7);
  kv.set('a', '1'); // unchanged: nothing to write
  kv.set('c', '3');
  kv.incr('n', 2);
  kv.incr('n', 3);
  kv.del('b');
  assert.equal(kv.statements(db, 5).length, 3); // c, n, delete b
  const before = db.queries;
  await kv.flush(db, 5);
  assert.equal(db.queries, before + 1, 'one batch for everything');
  const rows = Object.fromEntries(db.rows<{ key: string; value: string }>('SELECT key, value FROM kv').map((r) => [r.key, r.value]));
  assert.deepEqual(rows, { a: '1', c: '3', n: '5' });
  // setting after a delete brings the key back
  kv.del('c');
  kv.set('c', '9');
  await kv.flush(db, 6);
  assert.equal(db.row<{ value: string }>(`SELECT value FROM kv WHERE key = 'c'`)!.value, '9');
});

test('Kv: counters are added up inside the database, so overlapping runs do not lose each other\'s increments', async () => {
  const db = new FakeD1();
  await exec(db, `INSERT INTO kv (key, value, updated_at) VALUES ('buy:paper:today', '0.01', 0)`);
  const monitor = await Kv.load(db); // both runs start from the same snapshot
  const command = await Kv.load(db);
  assert.equal(monitor.incr('buy:paper:today', 0.01), 0.02);
  assert.equal(command.incr('buy:paper:today', 0.02), 0.03);
  command.incr('fresh', 1); // a key that does not exist yet
  await monitor.flush(db, 1);
  await command.flush(db, 2);
  const value = (key: string): number => Number(db.row<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key)!.value);
  assert.equal(value('buy:paper:today'), 0.04, '0.01 + 0.01 + 0.02, nothing overwritten');
  assert.equal(value('fresh'), 1);

  // an absolute write in the same run wins over (and then carries) the earlier counting
  const kv = await Kv.load(db);
  kv.incr('x', 2);
  kv.set('x', '10');
  kv.incr('x', 1);
  kv.incr('zero', 0);
  await kv.flush(db, 3);
  assert.equal(value('x'), 11);
  assert.equal(db.row(`SELECT value FROM kv WHERE key = 'zero'`), undefined, 'adding nothing writes nothing');
  // deleting after counting removes the key
  const again = await Kv.load(db);
  again.incr('x', 5);
  again.del('x');
  await again.flush(db, 4);
  assert.equal(db.row(`SELECT value FROM kv WHERE key = 'x'`), undefined);
});

test('Outbox: a run that saw no retry list does not erase the one another run stored in the meantime', async () => {
  const w = new World(Date.now()).install();
  try {
    const kv = await Kv.load(w.db); // loaded before the other run wrote its retry list
    await exec(w.db, `INSERT INTO kv (key, value, updated_at) VALUES ('outbox:retry', '["kept"]', 0)`);
    const out = new Outbox();
    out.push('hello');
    assert.equal(await out.flush(w.env, kv, new Budget(5)), null);
    await kv.flush(w.db, Date.now());
    assert.equal(w.db.row<{ value: string }>(`SELECT value FROM kv WHERE key = 'outbox:retry'`)?.value, '["kept"]');
    assert.match(w.telegramText, /hello/);
  } finally {
    w.restore();
  }
});

test('CountingDb stops a run cleanly at its query limit, batches count once', async () => {
  const db = new FakeD1();
  const counted = new CountingDb(db, 3);
  await one(counted, 'SELECT 1 AS x');
  await all(counted, 'SELECT 1 AS x');
  await counted.batch([counted.prepare('SELECT 1'), counted.prepare('SELECT 2'), counted.prepare('SELECT 3')]);
  assert.equal(counted.used, 3);
  assert.equal(counted.remaining, 0);
  await assert.rejects(() => one(counted, 'SELECT 1'), BudgetExceeded);
  counted.allow(2);
  await one(counted, 'SELECT 1 AS x');
  assert.equal(counted.remaining, 1);
});

test('locks: a second run is refused until the first releases or expires', async () => {
  const db = new FakeD1();
  const first = await acquireLock(db, 'cycle', 60_000, 1_000);
  assert.ok(first);
  assert.equal(await acquireLock(db, 'cycle', 60_000, 2_000), null);
  assert.ok(await acquireLock(db, 'monitor', 60_000, 2_000), 'a different job is independent');
  await releaseLock(db, 'cycle', 'someone-else');
  assert.equal(await acquireLock(db, 'cycle', 60_000, 3_000), null, 'only the owner can release');
  await releaseLock(db, 'cycle', first);
  const second = await acquireLock(db, 'cycle', 60_000, 4_000);
  assert.ok(second && second !== first);
  // a crashed run: the lock expires by itself
  assert.ok(await acquireLock(db, 'cycle', 60_000, 4_000 + 60_001));
});

test('config: defaults, overrides from /set, validation and reset', () => {
  const kv = new Kv(new Map());
  const env = { DB: new FakeD1() } as never;
  assert.equal(buildConfig(env, kv).filters.MIN_SCORE, FILTER_DEFAULTS.MIN_SCORE);
  saveOverride(kv, 'MIN_SCORE', 70);
  saveOverride(kv, 'TAKE_PROFIT_PCT', 0);
  const cfg = buildConfig(env, kv);
  assert.equal(cfg.filters.MIN_SCORE, 70);
  assert.equal(cfg.filters.TAKE_PROFIT_PCT, 0);
  assert.equal(cfg.filters.STOP_LOSS_PCT, FILTER_DEFAULTS.STOP_LOSS_PCT);
  resetOverrides(kv, 'MIN_SCORE');
  assert.equal(buildConfig(env, kv).filters.MIN_SCORE, FILTER_DEFAULTS.MIN_SCORE);
  resetOverrides(kv);
  assert.equal(buildConfig(env, kv).filters.TAKE_PROFIT_PCT, FILTER_DEFAULTS.TAKE_PROFIT_PCT);
  assert.ok(isFilterKey('MIN_SCORE'));
  assert.ok(!isFilterKey('__proto__') && !isFilterKey('toString') && !isFilterKey('PRIVATE_KEY'));
});

test('config: broken or hostile stored overrides are ignored; money comes from the environment', () => {
  assert.deepEqual(parseOverrides('not json'), {});
  assert.deepEqual(parseOverrides(JSON.stringify({ MIN_SCORE: 'high', NOPE: 1, STOP_LOSS_PCT: -5, TAKE_PROFIT_PCT: 150, __proto__: { x: 1 } })), { TAKE_PROFIT_PCT: 150 });
  const cfg = buildConfig({ DB: new FakeD1(), TRADE_MODE: 'live', BUY_AMOUNT_BNB: '0.02', SUBREQUEST_LIMIT: '900', D1_QUERY_LIMIT: '1' } as never, new Kv(new Map()));
  assert.equal(cfg.money.mode, 'live');
  assert.equal(cfg.money.buyBnb, 0.02);
  assert.equal(cfg.limits.subrequests, 900);
  assert.equal(cfg.limits.dbQueries, 5, 'never lower than the minimum a run needs');
  assert.equal(buildConfig({ DB: new FakeD1(), TRADE_MODE: 'anything-else' } as never, new Kv(new Map())).money.mode, 'paper', 'unknown mode falls back to the safe one');
});
