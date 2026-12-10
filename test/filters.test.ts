import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FILTER_DEFAULTS } from '../src/config.ts';
import type { Filters } from '../src/config.ts';
import { checkMarket, isPumping, worthChecking } from '../src/core/tokenFilter.ts';
import { Budget, BudgetExceeded } from '../src/http.ts';
import { parsePairs } from '../src/sources/dexscreener.ts';
import { tokensFromPools } from '../src/sources/geckoterminal.ts';
import { checkSecurity, combine, evaluateGoPlus, evaluateHoneypotIs } from '../src/sources/security.ts';
import { MockNet, status } from './helpers/net.ts';
import { DAY, PAIR, TOKEN, addr, dexPair, geckoPools, goplusOk, honeypotOk } from './helpers/fixtures.ts';

const f: Filters = { ...FILTER_DEFAULTS };
const NOW = 1_800_000_000_000;
const market = (over: Parameters<typeof dexPair>[0] = {}) => {
  const m = parsePairs([dexPair({ createdAt: NOW - 3 * DAY, ...over })], [over.token ?? TOKEN]).get(over.token ?? TOKEN);
  assert.ok(m, 'market parsed');
  return m;
};

test('parsePairs keeps the deepest pool, ignores other chains and builds the pool list', () => {
  const shallow = dexPair({ pair: addr(0xa1), liquidity: 5_000, priceUsd: 0.5 });
  const deep = dexPair({ pair: addr(0xa2), liquidity: 90_000, priceUsd: 0.0003 });
  const other = { ...dexPair({ pair: addr(0xa3), liquidity: 900_000 }), chainId: 'ethereum' };
  const out = parsePairs([shallow, deep, other, null, 'junk'], [TOKEN.toUpperCase().replace('0X', '0x')]);
  const m = out.get(TOKEN);
  assert.ok(m);
  assert.equal(m.pairAddress, addr(0xa2));
  assert.equal(m.priceUsd, 0.0003);
  assert.equal(m.liquidityUsd, 90_000);
  assert.deepEqual(m.allPairs.sort(), [addr(0xa1), addr(0xa2)]);
  assert.equal(m.change.h1, 45);
  assert.equal(m.txnsH1.buys + m.txnsH1.sells, 140);
  assert.equal(m.marketCapUsd, 1_400_000);
  assert.equal(parsePairs('nonsense', [TOKEN]).size, 0);
  assert.equal(parsePairs([], [TOKEN]).size, 0);
});

test('a healthy pumped token passes the discovery market filter', () => {
  const m = market();
  assert.deepEqual(checkMarket(m, f, NOW, 'discovery'), []);
  assert.ok(worthChecking(m, f, NOW));
  assert.ok(isPumping(m, f));
});

test('discovery filter: every rule rejects on its own', () => {
  const reasons = (over: Parameters<typeof dexPair>[0]) => checkMarket(market(over), f, NOW, 'discovery');
  assert.match(reasons({ h1: 5, h6: 10, h24: 20 }).join(), /not pumping/);
  assert.match(reasons({ createdAt: NOW - 20 * 60_000 }).join(), /too new/);
  assert.match(reasons({ createdAt: NOW - 45 * DAY }).join(), /too old/);
  assert.match(reasons({ liquidity: 3_000 }).join(), /liquidity/);
  assert.match(reasons({ vol24: 1_000 }).join(), /24h volume/);
  assert.match(reasons({ buys: 5, sells: 5 }).join(), /trades in 1h/);
  assert.match(reasons({ mcap: 10_000 }).join(), /market cap/);
  assert.match(reasons({ mcap: 900_000_000 }).join(), /market cap/);
  assert.match(reasons({ priceUsd: 0 }).join(), /no price/);
  assert.ok(!worthChecking(market({ liquidity: 3_000 }), f, NOW));
});

test('any one of the three pump windows is enough', () => {
  assert.ok(isPumping(market({ h1: 35, h6: 0, h24: 0 }), f));
  assert.ok(isPumping(market({ h1: 0, h6: 85, h24: 0 }), f));
  assert.ok(isPumping(market({ h1: 0, h6: 0, h24: 160 }), f));
  assert.ok(!isPumping(market({ h1: 29, h6: 79, h24: 149 }), f));
});

test('signal mode ignores the pump rule unless SIGNAL_REQUIRE_PUMP is set, and uses its own age/liquidity limits', () => {
  const flat = market({ h1: 1, h6: 2, h24: 3 });
  assert.deepEqual(checkMarket(flat, f, NOW, 'signal'), []);
  const strict = checkMarket(flat, { ...f, SIGNAL_REQUIRE_PUMP: 1 }, NOW, 'signal');
  assert.match(strict.join(), /not pumping/);
  // 5 minute old pool: discovery wants 60 min, signal 10 min
  assert.match(checkMarket(market({ createdAt: NOW - 5 * 60_000 }), f, NOW, 'signal').join(), /too new/);
  assert.deepEqual(checkMarket(market({ createdAt: NOW - 30 * 60_000, h1: 50 }), f, NOW, 'signal'), []);
  assert.match(checkMarket(market({ createdAt: NOW - 30 * 60_000, h1: 50 }), f, NOW, 'discovery').join(), /too new/);
  // volume and txn rules apply to discovery only
  assert.deepEqual(checkMarket(market({ vol24: 10, buys: 1, sells: 1, h1: 50 }), f, NOW, 'signal'), []);
});

test('zero switches the max-style rules off', () => {
  const m = market({ createdAt: NOW - 200 * DAY, mcap: 900_000_000 });
  assert.match(checkMarket(m, f, NOW, 'discovery').join(), /too old/);
  assert.deepEqual(checkMarket(m, { ...f, MAX_TOKEN_AGE_DAYS: 0, MAX_MCAP_USD: 0 }, NOW, 'discovery'), []);
});

test('tokensFromPools extracts base tokens and drops WBNB/stables and junk', () => {
  const json = geckoPools([TOKEN, addr(0x2222)]);
  json.data.push({ relationships: { base_token: { data: { id: 'bsc_0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' } } } });
  json.data.push({ relationships: {} });
  json.data.push(null);
  assert.deepEqual(tokensFromPools(json).sort(), [TOKEN, addr(0x2222)].sort());
  assert.deepEqual(tokensFromPools({}), []);
});

// ---------------------------------------------------------------------------------------------
// security

const gp = (over: Record<string, unknown> = {}) => (goplusOk(TOKEN, over) as any).result[TOKEN];
const exclude = new Set([PAIR]);

test('GoPlus: a clean token has no reasons', () => {
  const part = evaluateGoPlus(gp(), f, exclude);
  assert.equal(part.available, true);
  assert.deepEqual(part.reasons, []);
  assert.equal(Math.round(part.buyTaxPct), 1);
  assert.equal(part.creator, addr(0xc0ffee));
});

test('GoPlus: each red flag rejects', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ is_honeypot: '1' }, /honeypot/],
    [{ cannot_sell_all: '1' }, /cannot sell all/],
    [{ is_mintable: '1' }, /mintable/],
    [{ hidden_owner: '1' }, /hidden owner/],
    [{ transfer_pausable: '1' }, /paused/],
    [{ is_blacklisted: '1' }, /blacklist/],
    [{ owner_change_balance: '1' }, /balances/],
    [{ is_proxy: '1' }, /proxy/],
    [{ slippage_modifiable: '1' }, /tax can be changed/],
    [{ is_open_source: '0' }, /not verified/],
    [{ is_in_dex: '0' }, /not traded/],
    [{ buy_tax: '0.25' }, /buy tax 25\.0%/],
    [{ sell_tax: '0.4' }, /sell tax 40\.0%/],
    [{ creator_percent: '0.3' }, /creator holds 30\.0%/],
    [{ owner_percent: '0.3' }, /owner holds/],
    [{ holder_count: '12' }, /only 12 holders/],
    [{ lp_holders: [{ address: addr(0x5), percent: '1', is_locked: 0 }] }, /LP locked\/burned 0%/],
    [{ lp_holders: [] }, /LP lock unknown/],
    [{ holders: [{ address: addr(0x61), percent: '0.4' }, { address: addr(0x62), percent: '0.3' }] }, /top 10 holders own 70%/],
  ];
  for (const [over, pattern] of cases) {
    const part = evaluateGoPlus(gp(over), f, exclude);
    assert.match(part.reasons.join('; '), pattern, JSON.stringify(over));
  }
});

test('GoPlus: pools, burn addresses and locker-tagged holders do not count towards the top-10', () => {
  const holders = [
    { address: PAIR, percent: '0.4' },
    { address: '0x000000000000000000000000000000000000dead', percent: '0.2' },
    { address: addr(0x70), percent: '0.2', tag: 'Team Finance Locker' },
    { address: addr(0x71), percent: '0.05' },
  ];
  assert.deepEqual(evaluateGoPlus(gp({ holders }), f, exclude).reasons, []);
});

test('GoPlus: limits can be switched off with 0 and an empty answer means unavailable', () => {
  const lax = { ...f, MAX_BUY_TAX_PCT: 0, MIN_LP_LOCKED_PCT: 0, MIN_HOLDERS: 0 };
  assert.deepEqual(evaluateGoPlus(gp({ buy_tax: '0.9', lp_holders: [], holder_count: '3' }), lax, exclude).reasons, []);
  assert.equal(evaluateGoPlus({}, f, exclude).available, false);
  assert.equal(evaluateGoPlus(undefined, f, exclude).available, false);
  assert.equal(evaluateGoPlus(gp({ buy_tax: '' }), f, exclude).warnings.some((w) => /tax unknown/.test(w)), true);
});

test('honeypot.is: clean, honeypot, failed simulation, taxes and no data', () => {
  assert.deepEqual(evaluateHoneypotIs(honeypotOk(), f).reasons, []);
  assert.match(evaluateHoneypotIs(honeypotOk({ honeypotResult: { isHoneypot: true, honeypotReason: 'cannot sell' } }), f).reasons.join(), /honeypot: cannot sell/);
  assert.match(evaluateHoneypotIs(honeypotOk({ simulationSuccess: false }), f).reasons.join(), /simulation failed/);
  assert.match(evaluateHoneypotIs(honeypotOk({ simulationResult: { buyTax: 30, sellTax: 1 } }), f).reasons.join(), /buy tax 30/);
  assert.match(evaluateHoneypotIs(honeypotOk({ simulationResult: { buyTax: 1, sellTax: 1, transferTax: 40 } }), f).reasons.join(), /transfer tax/);
  assert.match(evaluateHoneypotIs(honeypotOk({ summary: { risk: 'very_high' } }), f).reasons.join(), /risk level/);
  assert.equal(evaluateHoneypotIs(honeypotOk({ summary: { risk: 'high' } }), f).warnings.length, 1);
  assert.equal(evaluateHoneypotIs({}, f).available, false);
  assert.equal(evaluateHoneypotIs(null, f).available, false);
});

test('combine: rejected wins over unavailable, unavailable is never "ok"', () => {
  const ok = evaluateGoPlus(gp(), f, exclude);
  const bad = evaluateGoPlus(gp({ is_honeypot: '1' }), f, exclude);
  assert.equal(combine([ok], [], []).status, 'ok');
  assert.equal(combine([ok], [], ['honeypot.is']).status, 'unavailable');
  assert.equal(combine([ok], [], ['honeypot.is']).verdict.ok, false);
  assert.equal(combine([bad], [], ['honeypot.is']).status, 'rejected');
  assert.equal(combine([ok], ['extra audit says no'], []).status, 'rejected');
  assert.equal(combine([], [], ['GoPlus', 'honeypot.is']).status, 'unavailable');
});

let net: MockNet;
beforeEach(() => {
  net = new MockNet();
  net.install();
});
afterEach(() => net.restore());

test('checkSecurity: both sources answer and agree -> ok', async () => {
  net.on('gopluslabs.io', goplusOk(TOKEN)).on('honeypot.is', honeypotOk());
  const result = await checkSecurity(new Budget(10), TOKEN, f, exclude);
  assert.equal(result.status, 'ok');
  assert.equal(result.verdict.ok, true);
  assert.equal(net.count('gopluslabs.io'), 1);
  assert.match(net.callsTo('gopluslabs.io')[0]!.url, new RegExp(`contract_addresses=${TOKEN}`));
});

test('checkSecurity: a honeypot found by the simulation rejects even though GoPlus is fine', async () => {
  net.on('gopluslabs.io', goplusOk(TOKEN)).on('honeypot.is', honeypotOk({ honeypotResult: { isHoneypot: true } }));
  const result = await checkSecurity(new Budget(10), TOKEN, f, exclude);
  assert.equal(result.status, 'rejected');
  assert.match(result.verdict.reasons.join(), /honeypot/);
});

test('checkSecurity fails closed: one source down = unavailable (never ok)', async () => {
  net.on('gopluslabs.io', goplusOk(TOKEN)).on('honeypot.is', status(503));
  const result = await checkSecurity(new Budget(10), TOKEN, f, exclude);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.verdict.ok, false);
  assert.match(result.verdict.reasons.join(), /honeypot\.is/);
});

test('checkSecurity: GoPlus without data for the token (new token) is unavailable, not ok', async () => {
  net.on('gopluslabs.io', { code: 1, result: {} }).on('honeypot.is', honeypotOk());
  const result = await checkSecurity(new Budget(10), TOKEN, f, exclude);
  assert.equal(result.status, 'unavailable');
});

test('checkSecurity: an extra audit (DEXTools) can only add reasons', async () => {
  net.on('gopluslabs.io', goplusOk(TOKEN)).on('honeypot.is', honeypotOk());
  const result = await checkSecurity(new Budget(10), TOKEN, f, exclude, async () => ['DEXTools: audit failed']);
  assert.equal(result.status, 'rejected');
  assert.match(result.verdict.reasons.join(), /DEXTools/);
  // an extra audit that throws is ignored (the other two sources decide)
  const again = await checkSecurity(new Budget(10), TOKEN, f, exclude, async () => {
    throw new Error('boom');
  });
  assert.equal(again.status, 'ok');
});

test('the request budget is enforced', async () => {
  net.on('gopluslabs.io', goplusOk(TOKEN)).on('honeypot.is', honeypotOk());
  const budget = new Budget(1);
  const result = await checkSecurity(budget, TOKEN, f, exclude);
  assert.equal(result.status, 'unavailable'); // the second call was refused by the budget
  assert.equal(budget.used, 1);
  assert.throws(() => new Budget(0).take(), BudgetExceeded);
});
