import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { runMonitor } from '../src/core/jobs.ts';
import { TOKEN, WALLET, addr, goplusOk } from './helpers/fixtures.ts';
import { receipt, rpcTx, transferLog, txHash } from './helpers/chain.ts';
import { World, watchWallet } from './helpers/world.ts';

const NOW = Date.now();
const MIN = 60_000;
let w: World;

beforeEach(() => {
  w = new World(NOW).install();
  watchWallet(w.db, WALLET, NOW);
});
afterEach(() => w.restore());

const run = (minutes = 0) => runMonitor(w.env, NOW + minutes * MIN);
const kv = (key: string): string | undefined => w.db.row<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key)?.value;
const positions = () => w.db.rows<any>(`SELECT * FROM positions ORDER BY id`);
const signals = () => w.db.rows<any>(`SELECT * FROM signals ORDER BY id`);

const leaderBuys = (n: number, block: number, o: Parameters<World['leaderBuys']>[2] = {}): string => w.leaderBuys(n, block, o);
const leaderSells = (n: number, block: number, o: Parameters<World['leaderSells']>[2]): string => w.leaderSells(n, block, o);

/** First run: the cursor starts at the current block. */
async function start(): Promise<void> {
  w.head = 1000;
  await run(0);
  assert.equal(kv('monitor:block'), '999');
}

test('first run only sets the cursor; nothing is read or sent', async () => {
  await start();
  assert.equal(w.net.count('eth_getLogs'), 0);
  assert.equal(signals().length, 0);
  assert.equal(w.sent.length, 0);
});

test('a watched wallet buys a meme coin: signal passes the same filters, a paper position opens and Telegram is told', async () => {
  await start();
  w.head = 1006;
  const hash = leaderBuys(1, 1004);
  const ctx = await run(1);
  assert.ok(ctx);
  assert.deepEqual(ctx.notes, []);

  const [signal] = signals();
  assert.equal(signal.state, 'passed');
  assert.equal(signal.wallet, WALLET);
  assert.equal(signal.token, TOKEN);
  assert.equal(signal.tx_hash, hash);
  assert.equal(Math.round(signal.spent_usd), 300); // 0.5 BNB at $600
  assert.ok(Math.abs(signal.leader_price_usd - 0.0003) < 1e-9);

  const [p] = positions();
  assert.equal(p.mode, 'paper');
  assert.equal(p.status, 'open');
  assert.equal(p.leader, WALLET);
  assert.equal(p.token, TOKEN);
  assert.equal(p.size_bnb, 0.01);
  assert.equal(p.entry_price_usd, 0.0003);
  assert.equal(p.decimals, 18);
  assert.equal(kv('buy:paper:' + new Date(NOW + MIN).toISOString().slice(0, 10)), '0.01');

  assert.equal(w.sent.length, 1);
  const text = w.sent[0]!.text;
  assert.match(text, /سیگنال معتبر/);
  assert.match(text, /MEME/);
  assert.match(text, /شبیه‌سازی/);
  assert.match(text, new RegExp(hash));
  assert.match(text, /امنیت: ✅/);
  assert.equal(kv('monitor:block'), '1005');
});

test('the same buy is never signalled twice (cursor moves on, tx is unique per wallet and token)', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  w.clearTelegram();
  w.head = 1010;
  await run(2);
  assert.equal(signals().length, 1);
  assert.equal(positions().length, 1);
  assert.equal(w.sent.length, 0);
  // even if the cursor were lost and the range read again, the unique key protects
  w.db.exec(`UPDATE kv SET value = '999' WHERE key = 'monitor:block'`);
  w.head = 1011;
  await run(3);
  assert.equal(signals().length, 1);
  assert.equal(positions().length, 1);
});

test('price already ran away from the leader entry: signal rejected, no position (and a message only if NOTIFY_REJECTED=1)', async () => {
  await start();
  w.head = 1006;
  w.setPrice(0.0003 * 1.6);
  leaderBuys(1, 1004);
  await run(1);
  assert.equal(signals()[0].state, 'rejected');
  assert.match(signals()[0].reasons, /above the leader/);
  assert.equal(positions().length, 0);
  assert.equal(w.sent.length, 0);

  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('filters', '{"NOTIFY_REJECTED":1}', 0)`);
  w.head = 1010;
  leaderBuys(2, 1008, { token: addr(0x2222) });
  w.setPrice(0.0003, addr(0x2222), { h1: 60 });
  w.trending = [TOKEN, addr(0x2222)];
  // second token is a normal, healthy one but with a honeypot flag
  w.goplus = (t) => goplusOk(t, t === addr(0x2222) ? { is_honeypot: '1' } : {});
  await run(2);
  assert.equal(signals()[1].state, 'rejected');
  assert.match(w.telegramText, /از فیلتر رد شد/);
  assert.match(w.telegramText, /honeypot/);
  assert.equal(positions().length, 0);
});

test('a small buy (dust) is skipped, not followed', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004, { bnb: 0.05 }); // $30
  await run(1);
  assert.equal(signals()[0].state, 'skipped');
  assert.match(signals()[0].reasons, /minimum/);
  assert.equal(positions().length, 0);
});

test('market filters apply to signals: too little liquidity is rejected', async () => {
  await start();
  w.head = 1006;
  w.setPrice(0.0003, TOKEN, { liquidity: 2_000 });
  leaderBuys(1, 1004);
  await run(1);
  assert.equal(signals()[0].state, 'rejected');
  assert.match(signals()[0].reasons, /liquidity/);
});

test('security APIs down: the signal waits (pending) and is decided on a later run; it expires when too old', async () => {
  await start();
  w.head = 1006;
  w.net.on('honeypot.is', new Response('{}', { status: 503 }));
  leaderBuys(1, 1004);
  const first = await run(1);
  assert.ok(first);
  assert.equal(signals()[0].state, 'pending');
  assert.equal(positions().length, 0);
  assert.match(first.notes.join(' '), /security check unavailable/);

  w.net.on('honeypot.is', () => ({ honeypotResult: { isHoneypot: false }, simulationSuccess: true, simulationResult: { buyTax: 1, sellTax: 1 }, summary: { risk: 'low' } }));
  w.head = 1008;
  await run(3);
  assert.equal(signals()[0].state, 'passed');
  assert.equal(positions().length, 1);

  // another one that stays unanswered for longer than MAX_SIGNAL_DELAY_MIN
  w.net.on('honeypot.is', new Response('{}', { status: 503 }));
  w.setPrice(0.0003, addr(0x3333));
  leaderBuys(2, 1010, { token: addr(0x3333) });
  w.head = 1012;
  await run(4);
  assert.equal(signals()[1].state, 'pending');
  await run(20);
  assert.equal(signals()[1].state, 'expired');
});

test('the same token bought by two watched wallets opens only one position', async () => {
  const second = addr(0xcafe);
  watchWallet(w.db, second, NOW, 70);
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  leaderBuys(2, 1004, { wallet: second });
  await run(1);
  assert.equal(signals().filter((s) => s.state === 'passed').length, 2);
  assert.equal(positions().length, 1);
  assert.match(w.telegramText, /از قبل در پوزیشن/);
});

test('take profit: price doubles, the position closes with PnL after friction and Telegram is told', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  w.clearTelegram();

  w.setPrice(0.0003 * 1.5);
  await run(2);
  assert.equal(positions()[0].status, 'open');
  assert.equal(w.sent.length, 0);

  w.setPrice(0.0003 * 2.2);
  await run(3);
  const p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'take_profit');
  assert.ok(p.pnl_pct > 100 && p.pnl_pct < 115, `pnl ${p.pnl_pct}`);
  assert.ok(p.pnl_bnb > 0);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, /موقعیت بسته شد/);
  assert.match(w.sent[0]!.text, /حد سود/);
});

test('stop loss and the daily loss limit', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  w.setPrice(0.0003 * 0.6);
  await run(2);
  const p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'stop_loss');
  assert.ok(p.pnl_pct < -40);
  const day = new Date(NOW + 2 * MIN).toISOString().slice(0, 10);
  assert.ok(Number(kv(`loss:paper:${day}`)) > 0, 'the loss is counted for the daily limit');
});

test('the leader sells: our copy closes once enough of his position is sold (and sells are counted proportionally)', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004, { tokens: 1_000_000n });
  await run(1);
  w.clearTelegram();

  w.head = 1010;
  leaderSells(2, 1008, { tokens: 300_000n }); // 30% of what he bought
  await run(2);
  let p = positions()[0];
  assert.equal(p.status, 'open');
  assert.ok(Math.abs(p.leader_sold_fraction - 0.3) < 1e-9, `fraction ${p.leader_sold_fraction}`);

  w.head = 1014;
  leaderSells(3, 1012, { tokens: 300_000n }); // now 60% >= COPY_SELL_PCT 50
  await run(3);
  p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'leader_sold');
  assert.match(w.telegramText, /کیف پول مرجع فروخت/);
});

test('a leader sell before the signal was evaluated cancels the pending signal', async () => {
  await start();
  w.head = 1006;
  w.net.on('honeypot.is', new Response('{}', { status: 503 })); // keeps the signal pending
  leaderBuys(1, 1004);
  await run(1);
  assert.equal(signals()[0].state, 'pending');
  w.head = 1010;
  leaderSells(2, 1008, { tokens: 1_000_000n });
  await run(2);
  assert.equal(signals()[0].state, 'skipped');
  assert.match(signals()[0].reasons, /already sold/);
  assert.equal(positions().length, 0);
});

test('open-position limit: the next signal is only tracked ("watch": no money, but reports and closing notices)', async () => {
  const w2 = addr(0x2222);
  w.restore();
  w = new World(NOW, { MAX_OPEN_POSITIONS: '1' }).install();
  watchWallet(w.db, WALLET, NOW);
  w.setPrice(0.0003, w2);
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  leaderBuys(2, 1004, { token: w2 });
  await run(1);
  const rows = positions();
  assert.deepEqual(rows.map((r) => r.mode).sort(), ['paper', 'watch']);
  assert.equal(rows.find((r) => r.mode === 'watch').size_bnb, 0);
  assert.match(w.telegramText, /فقط <b>رصد<\/b> می‌شود/);

  // the tracked token closes on its own rules too, without touching the money counters
  w.setPrice(0.0003 * 0.5, w2);
  await run(2);
  const tracked = positions().find((r) => r.mode === 'watch');
  assert.equal(tracked.status, 'closed');
  assert.equal(tracked.pnl_bnb, 0);
});

test('paused copy-trading still tracks the token but opens no paper/real position', async () => {
  w.db.exec(`INSERT INTO kv (key, value, updated_at) VALUES ('paused', '1', 0)`);
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  assert.deepEqual(positions().map((p) => p.mode), ['watch']);
  assert.match(w.telegramText, /\/pause/);
});

test('a token that disappears from the market for 15+ minutes is closed as a probable rug', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  w.pairs.delete(TOKEN);
  await run(2);
  assert.equal(positions()[0].status, 'open', 'first sighting only starts the timer');
  assert.ok(positions()[0].missing_since);
  await run(10);
  assert.equal(positions()[0].status, 'open');
  await run(18);
  const p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'no_price');
  assert.ok(p.pnl_pct < -95);
});

test('a price-feed outage does not close anything', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  w.dexDown = true;
  w.paprikaStatus = 503;
  const ctx = await run(40);
  assert.ok(ctx);
  assert.match(ctx.notes.join(' '), /prices unavailable/);
  assert.equal(positions()[0].status, 'open');
});

test('DexScreener down: prices come from DexPaprika, and a token the fallback does not know is never treated as rugged', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  await run(1);
  w.dexDown = true;
  const ctx = await run(40);
  assert.ok(ctx);
  assert.match(ctx.notes.join(' '), /prices from DexPaprika/);
  assert.equal(positions()[0].status, 'open');
  // the fallback does not know the token any more: "missing for a long time" needs DexScreener's own answer, so nothing closes
  w.pairs.delete(TOKEN);
  await run(60);
  await run(120);
  assert.equal(positions()[0].status, 'open');
  assert.equal(positions()[0].missing_since, null);
});

test('RPC trouble: the cursor does not move, the next run reads the same blocks again', async () => {
  await start();
  w.head = 1006;
  leaderBuys(1, 1004);
  w.rpcDown = true;
  const failed = await run(1);
  assert.ok(failed);
  assert.match(failed.notes.join(' '), /monitor:/);
  assert.equal(kv('monitor:block'), '999');
  assert.equal(signals().length, 0);
  w.rpcDown = false; // the node is back: nothing was lost
  await run(2);
  assert.equal(signals().length, 1);
  assert.equal(kv('monitor:block'), '1005');
});

test('a receipt that is not available yet holds the cursor so the transaction is read on the next run', async () => {
  await start();
  w.head = 1006;
  const hash = leaderBuys(1, 1004);
  const receiptOf = w.receipts.get(hash)!;
  w.receipts.delete(hash);
  await run(1);
  assert.equal(signals().length, 0);
  assert.equal(kv('monitor:block'), '1003', 'stops just before the block of the missing receipt');
  w.receipts.set(hash, receiptOf);
  w.head = 1008;
  await run(2);
  assert.equal(signals().length, 1);
  assert.equal(kv('monitor:block'), '1007');
});

test('the cursor never moves backwards when the node answers with an older head', async () => {
  await start();
  w.head = 990;
  await run(1);
  assert.equal(kv('monitor:block'), '999');
});

test('a plain token transfer into the wallet (airdrop) is not a buy', async () => {
  await start();
  w.head = 1006;
  const hash = txHash(7);
  const log = transferLog(TOKEN, addr(0x7777), WALLET, 5n * 10n ** 18n, 1004, hash);
  w.logs.push(log);
  w.txs.set(hash, rpcTx(hash, addr(0x7777), 0n));
  w.receipts.set(hash, receipt(hash, 1004, [log]));
  await run(1);
  assert.equal(signals().length, 0);
});

test('runs that overlap are refused by the lock instead of running twice', async () => {
  await start();
  const [a, b] = await Promise.all([run(1), run(1)]);
  assert.ok((a === null) !== (b === null));
});
