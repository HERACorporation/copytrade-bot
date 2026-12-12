import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { runCycle } from '../src/core/jobs.ts';
import { Budget, HttpError, RateLimited, USER_AGENT, fetchJson, parseRetryAfter } from '../src/http.ts';
import { MockNet, status } from './helpers/net.ts';
import { World } from './helpers/world.ts';

let net: MockNet;
beforeEach(() => {
  net = new MockNet();
  net.install();
});
afterEach(() => net.restore());

const NOW = 1_800_000_000_000;
const limited = (headers: Record<string, string> = {}): Response => new Response('{}', { status: 429, headers });
const budgetAt = (limit = 20): Budget => {
  const b = new Budget(limit);
  b.clock = () => NOW;
  return b;
};

test('parseRetryAfter reads seconds and dates, and nothing else', () => {
  assert.equal(parseRetryAfter('5', NOW), 5000);
  assert.equal(parseRetryAfter('0', NOW), 0);
  assert.equal(parseRetryAfter(new Date(NOW + 7000).toUTCString(), NOW), 7000);
  assert.equal(parseRetryAfter(new Date(NOW - 7000).toUTCString(), NOW), 0);
  assert.equal(parseRetryAfter('soon', NOW), null);
  assert.equal(parseRetryAfter('', NOW), null);
  assert.equal(parseRetryAfter(null, NOW), null);
});

test('a 429 pauses the host: later calls fail at once, cost no budget and send nothing; other hosts are unaffected', async () => {
  net.on('busy.test', limited());
  net.on('fine.test', { ok: true });
  const budget = budgetAt();
  await assert.rejects(
    () => fetchJson(budget, 'https://busy.test/a', { cooldown: true }),
    (e: Error) => e instanceof RateLimited && e instanceof HttpError && (e as RateLimited).status === 429 && !(e as RateLimited).skipped,
  );
  assert.equal(budget.used, 1, 'a 429 without Retry-After is not retried');
  assert.equal(budget.cooldowns.get('busy.test'), NOW + 120_000);

  await assert.rejects(
    () => fetchJson(budget, 'https://busy.test/b', { cooldown: true }),
    (e: Error) => e instanceof RateLimited && (e as RateLimited).skipped && /resting 2 more min/.test(e.message),
  );
  assert.equal(budget.used, 1, 'the skipped call costs nothing');
  assert.equal(net.count('busy.test'), 1);
  assert.deepEqual(await fetchJson(budget, 'https://fine.test/x', { cooldown: true }), { ok: true });
});

test('hosts that are not opted in (RPC, Telegram) are never paused', async () => {
  net.on('rpc.test', limited());
  const budget = budgetAt();
  await assert.rejects(() => fetchJson(budget, 'https://rpc.test/', { retries: 0 }), RateLimited);
  await assert.rejects(() => fetchJson(budget, 'https://rpc.test/', { retries: 0 }), RateLimited);
  assert.equal(budget.cooldowns.size, 0);
  assert.equal(net.count('rpc.test'), 2);
});

test('a short Retry-After is waited for once; a long one is not, and sets the pause length', async () => {
  let calls = 0;
  net.on('short.test', () => (++calls === 1 ? limited({ 'retry-after': '1' }) : { ok: true }));
  const budget = budgetAt();
  assert.deepEqual(await fetchJson(budget, 'https://short.test/x', { cooldown: true }), { ok: true });
  assert.equal(budget.used, 2);
  assert.equal(budget.cooldowns.size, 0);

  net.on('long.test', limited({ 'retry-after': '600' }));
  await assert.rejects(() => fetchJson(budget, 'https://long.test/x', { cooldown: true }), RateLimited);
  assert.equal(budget.used, 3, 'no retry for a long wait');
  assert.equal(budget.cooldowns.get('long.test'), NOW + 600_000);

  net.on('tiny.test', limited({ 'retry-after': '5' }));
  await assert.rejects(() => fetchJson(budget, 'https://tiny.test/x', { cooldown: true }), RateLimited);
  assert.equal(budget.cooldowns.get('tiny.test'), NOW + 60_000, 'never shorter than a minute');

  net.on('huge.test', limited({ 'retry-after': '99999' }));
  await assert.rejects(() => fetchJson(budget, 'https://huge.test/x', { cooldown: true }), RateLimited);
  assert.equal(budget.cooldowns.get('huge.test'), NOW + 30 * 60_000, 'never longer than half an hour');
});

test('the pause doubles while the host keeps answering 429 and is forgotten after one good answer', async () => {
  const recovered: string[] = [];
  const stored: [string, number, number][] = [];
  const budget = budgetAt();
  budget.onRecovered = (h) => recovered.push(h);
  budget.onCooldown = (h, until, ms) => stored.push([h, until, ms]);
  net.on('again.test', limited());

  await assert.rejects(() => fetchJson(budget, 'https://again.test/', { cooldown: true }), RateLimited);
  budget.clock = () => NOW + 3 * 60_000; // the first pause (2 min) is over
  await assert.rejects(() => fetchJson(budget, 'https://again.test/', { cooldown: true }), RateLimited);
  budget.clock = () => NOW + 10 * 60_000;
  await assert.rejects(() => fetchJson(budget, 'https://again.test/', { cooldown: true }), RateLimited);
  assert.deepEqual(stored.map((s) => s[2]), [120_000, 240_000, 480_000]);

  net.on('again.test', { ok: true });
  budget.clock = () => NOW + 30 * 60_000;
  assert.deepEqual(await fetchJson(budget, 'https://again.test/', { cooldown: true }), { ok: true });
  assert.deepEqual(recovered, ['again.test']);
  assert.equal(budget.cooldowns.size, 0);
  assert.equal(budget.pauseLengths.size, 0);

  // a 429 long after the last streak starts again from the base length
  net.on('again.test', limited());
  await assert.rejects(() => fetchJson(budget, 'https://again.test/', { cooldown: true }), RateLimited);
  assert.equal(stored.at(-1)![2], 120_000);
});

test('respectCooldowns = false (the /selftest) really probes a paused host', async () => {
  net.on('probe.test', { ok: true });
  const budget = budgetAt();
  budget.cool('probe.test', NOW + 600_000, 120_000);
  await assert.rejects(() => fetchJson(budget, 'https://probe.test/', { cooldown: true }), RateLimited);
  budget.respectCooldowns = false;
  assert.deepEqual(await fetchJson(budget, 'https://probe.test/', { cooldown: true }), { ok: true });
});

test('requests carry a User-Agent (Workers send none) that a caller can override, and text mode returns the raw body', async () => {
  net.on('ua.test', () => new Response('data: {"a":1}\n\n', { status: 200 }));
  const text = await fetchJson<string>(budgetAt(), 'https://ua.test/', { as: 'text' });
  assert.equal(text, 'data: {"a":1}\n\n');
  assert.equal((net.calls[0]!.headers as any)['user-agent'], USER_AGENT);
  await fetchJson<string>(budgetAt(), 'https://ua.test/', { as: 'text', headers: { 'user-agent': 'custom' } });
  assert.equal((net.calls[1]!.headers as any)['user-agent'], 'custom');
  net.on('gone.test', status(404));
  await assert.rejects(() => fetchJson(budgetAt(), 'https://gone.test/', { cooldown: true }), (e: Error) => !(e instanceof RateLimited) && (e as HttpError).status === 404);
});

test('a cycle that gets a 429 from GeckoTerminal asks once, remembers the pause, and does not ask again the next minute', async () => {
  net.restore();
  const w = new World(NOW).install();
  try {
    w.net.on('geckoterminal.com', limited());
    const first = await runCycle(w.env, NOW);
    assert.ok(first);
    assert.equal(w.net.count('geckoterminal.com'), 1, 'the three windows are asked one after another and the first 429 stops the rest');
    assert.match(first.notes.join(' '), /GeckoTerminal 1h/);
    assert.match(w.db.row<any>(`SELECT value FROM kv WHERE key = 'cool:api.geckoterminal.com'`)!.value, new RegExp(`^${NOW + 120_000}:120000$`));

    await runCycle(w.env, NOW + 60_000);
    assert.equal(w.net.count('geckoterminal.com'), 1, 'still paused');
  } finally {
    w.restore();
  }
});
