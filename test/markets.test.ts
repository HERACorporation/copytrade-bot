import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { WBNB } from '../src/chain/constants.ts';
import { runCycle } from '../src/core/jobs.ts';
import { Budget } from '../src/http.ts';
import { applyPool, paprikaMarket, paprikaMarkets, paprikaPumping, parseTokenDetails } from '../src/sources/dexpaprika.ts';
import { fetchMarketsAny } from '../src/sources/markets.ts';
import { DAY, PAIR, TOKEN, addr, paprikaPools, paprikaToken } from './helpers/fixtures.ts';
import { status } from './helpers/net.ts';
import { World } from './helpers/world.ts';

let w: World;
const NOW = Date.now();
beforeEach(() => {
  w = new World(NOW).install();
});
afterEach(() => w.restore());

const T2 = addr(0x2222);
const paprikaCalls = () => w.net.count('api.dexpaprika.com');

test('parseTokenDetails maps price, liquidity, volumes, changes, 1h trades and market cap; unknown tokens give null', () => {
  const m = parseTokenDetails(paprikaToken({ token: TOKEN, priceUsd: 0.0003, liquidity: 80_000, createdAt: NOW - 3 * DAY }), TOKEN)!;
  assert.equal(m.address, TOKEN);
  assert.equal(m.symbol, 'MEME');
  assert.equal(m.priceUsd, 0.0003);
  assert.equal(m.liquidityUsd, 80_000);
  assert.deepEqual(m.change, { m5: 2, h1: 45, h6: 120, h24: 260 });
  assert.equal(m.volume.h24, 300_000);
  assert.deepEqual(m.txnsH1, { buys: 80, sells: 60 });
  assert.equal(m.marketCapUsd, 1_500_000);
  assert.equal(Math.round((NOW - m.pairCreatedAt!) / DAY), 3);
  assert.equal(m.priceNative, 0, 'no native price: the BNB/USD learner ignores it');
  assert.equal(m.pairAddress, '', 'no pool yet: a live trade is refused for it');
  assert.ok(m.labels.includes('dexpaprika'));

  assert.equal(parseTokenDetails(paprikaToken({ priceUsd: 0 }), TOKEN), null);
  assert.equal(parseTokenDetails({ symbol: 'X' }, TOKEN), null);
  assert.equal(parseTokenDetails(null, TOKEN), null);
});

test('parseTokenDetails marks a token whose answer carries no price-change field (so the pump filter is never fed fake zeros silently)', () => {
  const full = parseTokenDetails(paprikaToken({ token: TOKEN }), TOKEN)!;
  assert.ok(!full.labels.includes('nochange'));
  const raw = paprikaToken({ token: TOKEN });
  for (const key of ['24h', '6h', '1h', '5m']) delete raw.summary[key].last_price_usd_change;
  const bare = parseTokenDetails(raw, TOKEN)!;
  assert.ok(bare.labels.includes('nochange'));
  assert.ok(bare.labels.includes('dexpaprika'));
  assert.equal(bare.priceUsd, full.priceUsd, 'price and liquidity are still read');
});

test('applyPool adds pair, dex, quote token and creation time, normalises the dex name, and ignores unusable pools', () => {
  const base = parseTokenDetails(paprikaToken({ token: TOKEN }), TOKEN)!;
  const v2 = applyPool(base, paprikaPools({ token: TOKEN, pair: PAIR, createdAt: NOW - 5 * DAY, dexId: 'pancakeswap_v2' }));
  assert.equal(v2.pairAddress, PAIR);
  assert.equal(v2.dexId, 'pancakeswap');
  assert.equal(v2.quoteAddress, WBNB);
  assert.ok(v2.labels.includes('v2'));
  assert.equal(Math.round((NOW - v2.pairCreatedAt!) / DAY), 5);
  assert.deepEqual(v2.allPairs, [PAIR]);

  assert.ok(applyPool(base, paprikaPools({ token: TOKEN, dexId: 'pancakeswap_v3' })).labels.includes('v3'));
  assert.equal(applyPool(base, paprikaPools({ token: T2 })).pairAddress, '', 'a pool of another token is not used');
  assert.equal(applyPool(base, paprikaPools({ token: TOKEN, pair: '0x' + 'ab'.repeat(32) })).pairAddress, '', 'a 32-byte pool id is not a pair address');
  assert.equal(applyPool(base, { results: 'nope' }), base);
});

test('paprikaMarket: lite mode is one request, full mode two, a pool failure keeps the price, an unknown token is null', async () => {
  const budget = new Budget(20);
  assert.ok(await paprikaMarket(budget, TOKEN, false));
  assert.equal(budget.used, 1);
  const full = (await paprikaMarket(budget, TOKEN, true))!;
  assert.equal(budget.used, 3);
  assert.equal(full.pairAddress, PAIR);

  w.net.on('pools/search', status(500));
  const noPool = (await paprikaMarket(budget, TOKEN, true))!;
  assert.equal(noPool.pairAddress, '');
  assert.equal(noPool.priceUsd, 0.0003);

  assert.equal(await paprikaMarket(budget, T2, false), null, '404');
});

test('paprikaMarkets reads only the first few tokens and stops at a rate limit but keeps what it got', async () => {
  w.pairs.set(T2, { token: T2 });
  const some = await paprikaMarkets(new Budget(30), [TOKEN, T2, addr(0x3333)], 2, false);
  assert.deepEqual([...some.keys()], [TOKEN, T2]);

  let n = 0;
  w.net.on('api.dexpaprika.com', () => (++n === 1 ? paprikaToken({ token: TOKEN }) : new Response('{}', { status: 429 })));
  const partial = await paprikaMarkets(new Budget(30), [TOKEN, T2], 5, false);
  assert.deepEqual([...partial.keys()], [TOKEN]);
  assert.equal(n, 2, 'nothing is asked after the 429');
});

test('paprikaPumping returns the non-quote tokens of the pools its filters find (one request)', async () => {
  w.net.on('api.dexpaprika.com', () => ({
    results: [
      { id: PAIR, tokens: [{ id: TOKEN }, { id: WBNB }] },
      { id: addr(0x9), tokens: [{ id: WBNB }, { id: T2 }] },
      { id: addr(0xa), tokens: [{ id: TOKEN }, { id: WBNB }] },
    ],
  }));
  const found = await paprikaPumping(new Budget(10), 25_000, 50_000);
  assert.deepEqual(found, [TOKEN, T2]);
  const url = w.net.callsTo('api.dexpaprika.com')[0]!.url;
  assert.match(url, /pools\/search\?/);
  assert.match(url, /liquidity_usd_min=25000/);
  assert.match(url, /volume_usd_24h_min=50000/);
  assert.match(url, /order_by=price_change_percentage_1h/);
});

test('fetchMarketsAny: DexScreener is used when it answers; otherwise the first few tokens come from DexPaprika', async () => {
  w.pairs.set(T2, { token: T2 });
  const ok = await fetchMarketsAny(new Budget(20), [TOKEN, T2], { fallbackMax: 4, full: true });
  assert.equal(ok.source, 'dexscreener');
  assert.equal(ok.complete, true);
  assert.equal(ok.markets.size, 2);
  assert.equal(paprikaCalls(), 0);

  w.dexDown = true;
  const fallback = await fetchMarketsAny(new Budget(20), [TOKEN, T2], { fallbackMax: 1, full: true });
  assert.equal(fallback.source, 'dexpaprika');
  assert.equal(fallback.complete, false, 'a missing token proves nothing');
  assert.deepEqual([...fallback.markets.keys()], [TOKEN]);
  assert.equal(paprikaCalls(), 2, 'details + pool for one token');
});

test('fetchMarketsAny: with no fallback, or when DexPaprika knows nothing or is down too, the original DexScreener error is reported', async () => {
  w.dexDown = true;
  await assert.rejects(() => fetchMarketsAny(new Budget(20), [TOKEN], { fallbackMax: 0, full: true }), /503 from api\.dexscreener\.com/);
  assert.equal(paprikaCalls(), 0);
  w.paprikaStatus = 503;
  await assert.rejects(() => fetchMarketsAny(new Budget(20), [TOKEN], { fallbackMax: 3, full: false }), /503 from api\.dexscreener\.com/);
  w.paprikaStatus = 200;
  w.pairs.delete(TOKEN);
  await assert.rejects(() => fetchMarketsAny(new Budget(20), [TOKEN], { fallbackMax: 3, full: false }), /503 from api\.dexscreener\.com/);
});

test('fetchMarketsAny: after a 429 from DexScreener the next call in the same run skips it and goes straight to DexPaprika', async () => {
  w.net.on('api.dexscreener.com', new Response('{}', { status: 429 }));
  const budget = new Budget(20);
  const first = await fetchMarketsAny(budget, [TOKEN], { fallbackMax: 2, full: false });
  assert.equal(first.source, 'dexpaprika');
  assert.equal(w.net.count('api.dexscreener.com'), 1);
  const second = await fetchMarketsAny(budget, [TOKEN], { fallbackMax: 2, full: false });
  assert.equal(second.source, 'dexpaprika');
  assert.equal(w.net.count('api.dexscreener.com'), 1, 'paused: not asked again');
});

test('a cycle with DexScreener rate limited still finds the token through DexPaprika and remembers the pause', async () => {
  w.net.on('api.dexscreener.com', new Response('{}', { status: 429 }));
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.match(ctx.notes.join(' '), /market data from DexPaprika \(DexScreener unavailable\): 1 of 1/);
  const token = w.db.row<any>(`SELECT * FROM tokens WHERE address = ?`, TOKEN)!;
  assert.equal(token.status, 'passed');
  assert.equal(token.sec_ok, 1);
  assert.match(w.db.row<any>(`SELECT value FROM kv WHERE key = 'cool:api.dexscreener.com'`)!.value, /^\d+:120000$/);
  assert.equal(w.net.count('api.dexscreener.com'), 1);
  assert.deepEqual(w.net.unmatched, []);
});

test('with both market sources down the cycle reports it, keeps running, and rejects nothing by mistake', async () => {
  w.dexDown = true;
  w.paprikaStatus = 503;
  const ctx = await runCycle(w.env, NOW);
  assert.ok(ctx);
  assert.match(ctx.notes.join(' '), /DexScreener: HTTP 503/);
  assert.equal(w.db.row<any>(`SELECT * FROM tokens WHERE address = ?`, TOKEN), undefined, 'no verdict is stored without market data');
});
