import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { SELECTOR } from '../src/chain/abi.ts';
import { PANCAKE_V2_ROUTER, WBNB, WITHDRAWAL_TOPIC } from '../src/chain/constants.ts';
import { signerFactory } from '../src/chain/signer.ts';
import type { LegacyTx } from '../src/chain/signer.ts';
import { runMonitor } from '../src/core/jobs.ts';
import { TOKEN, WALLET, addr } from './helpers/fixtures.ts';
import { BNB, hex, receipt, transferLog, txHash, withdrawalLog, word } from './helpers/chain.ts';
import { World, watchWallet } from './helpers/world.ts';
import { addressToTopic } from '../src/chain/abi.ts';

const NOW = Date.now();
const MIN = 60_000;
const BOT = addr(0xb07b07);
const MAX = (1n << 256n) - 1n;
const original = signerFactory.create;

let w: World;
let signed: LegacyTx[];
let sent: string[];
// state of the fake chain for the bot's own wallet
let tokenBalance: bigint;
let allowance: bigint;
let quoteOut: bigint;
let gasPriceWei: bigint;
let estimateFails: string | null;

function liveWorld(env: Record<string, string | undefined> = {}): World {
  const world = new World(NOW, { TRADE_MODE: 'live', PRIVATE_KEY: '0x' + '2'.repeat(64), MAX_GAS_GWEI: '3', ...env }).install();
  Object.assign(world.handlers, {
    eth_gasPrice: () => hex(gasPriceWei),
    eth_getTransactionCount: () => '0x7',
    eth_estimateGas: () => {
      if (estimateFails) throw new Error(estimateFails);
      return hex(200_000n);
    },
    eth_sendRawTransaction: ([raw]: string[]) => {
      sent.push(raw);
      return txHash(500 + sent.length);
    },
    eth_call: ([call]: { to: string; data: string }[]) => {
      const data = String(call.data);
      if (data.startsWith(SELECTOR.decimals)) return word(18n);
      if (data.startsWith(SELECTOR.getAmountsOut)) return '0x' + word(32n).slice(2) + word(2n).slice(2) + word(10n ** 16n).slice(2) + word(quoteOut).slice(2);
      if (data.startsWith(SELECTOR.balanceOf)) return word(tokenBalance);
      if (data.startsWith(SELECTOR.allowance)) return word(allowance);
      throw new Error(`unexpected eth_call ${data.slice(0, 10)}`);
    },
  });
  watchWallet(world.db, WALLET, NOW);
  return world;
}

beforeEach(() => {
  signed = [];
  sent = [];
  tokenBalance = 0n;
  allowance = 0n;
  quoteOut = 19_500n * 10n ** 18n; // 20,000 tokens expected for 0.01 BNB at $600 / $0.0003: 2.5% impact
  gasPriceWei = 1_000_000_000n;
  estimateFails = null;
  signerFactory.create = async () => ({
    address: BOT,
    sign: async (tx: LegacyTx) => {
      signed.push(tx);
      return `0xsigned${signed.length}`;
    },
  });
  w = liveWorld();
});
afterEach(() => {
  w.restore();
  signerFactory.create = original;
});

const run = (minutes: number) => runMonitor(w.env, NOW + minutes * MIN);
const positions = () => w.db.rows<any>(`SELECT * FROM positions ORDER BY id`);
const last = () => positions()[positions().length - 1];

async function leaderBuysAndCopy(): Promise<void> {
  w.head = 1000;
  await run(0);
  w.head = 1006;
  w.leaderBuys(1, 1004);
  await run(1);
}

const buyHash = (): string => txHash(501);

test('live buy: a passing signal sends ONE real PancakeSwap V2 buy with the configured size, slippage and gas cap', async () => {
  await leaderBuysAndCopy();
  const [p] = positions();
  assert.equal(p.mode, 'live');
  assert.equal(p.status, 'opening');
  assert.equal(p.buy_tx, buyHash());
  assert.equal(sent.length, 1);
  assert.equal(signed.length, 1);

  const tx = signed[0]!;
  assert.equal(tx.chainId, 56);
  assert.equal(tx.to, PANCAKE_V2_ROUTER);
  assert.equal(tx.value, 10n ** 16n, '0.01 BNB');
  assert.equal(tx.nonce, 7);
  assert.equal(tx.gasPrice, 1_100_000_000n, 'node gas price +10%');
  assert.equal(tx.gas, 260_000n, 'estimate +30%');
  assert.ok(tx.data.startsWith(SELECTOR.swapExactETHForTokensSupportingFee));
  const words = tx.data.slice(10).match(/.{64}/g)!;
  const minOut = BigInt('0x' + words[0]);
  // quote 19,500 tokens, slippage 12% + buy tax 1% -> 87% of the quote
  assert.equal(minOut, (quoteOut * 8700n) / 10000n);
  assert.equal('0x' + words[2]!.slice(24), BOT, 'tokens are delivered to the bot wallet');
  assert.equal('0x' + words[5]!.slice(24), WBNB);
  assert.equal('0x' + words[6]!.slice(24), TOKEN);
  assert.match(w.telegramText, /خرید <b>واقعی<\/b> ارسال شد/);
  assert.match(w.telegramText, /سیگنال معتبر/);
});

test('the buy is confirmed next minute: the position opens at the effective price and the router is approved', async () => {
  await leaderBuysAndCopy();
  w.clearTelegram();
  tokenBalance = 19_000n * 10n ** 18n;
  w.receipts.set(buyHash(), receipt(buyHash(), 1010, []));
  await run(2);
  const p = positions()[0];
  assert.equal(p.status, 'open');
  assert.equal(p.token_amount, tokenBalance.toString());
  // 0.01 BNB x $600 = $6 for 19,000 tokens
  assert.ok(Math.abs(p.entry_price_usd - 6 / 19_000) < 1e-12);
  assert.match(w.telegramText, /خرید واقعی تأیید شد/);
  assert.equal(sent.length, 2, 'buy + approve');
  const approve = signed[1]!;
  assert.equal(approve.to, TOKEN);
  assert.equal(approve.value, 0n);
  assert.ok(approve.data.startsWith(SELECTOR.approve));
  assert.ok(approve.data.toLowerCase().includes(PANCAKE_V2_ROUTER.slice(2)));
  assert.ok(approve.data.endsWith('f'.repeat(64)), 'unlimited allowance for the router only');
});

async function openLive(): Promise<void> {
  await leaderBuysAndCopy();
  tokenBalance = 19_000n * 10n ** 18n;
  w.receipts.set(buyHash(), receipt(buyHash(), 1010, []));
  await run(2);
  allowance = MAX;
  const approveHash = positions()[0].approve_tx as string;
  w.receipts.set(approveHash, receipt(approveHash, 1012, [])); // the approval after the buy was mined
  w.clearTelegram();
}

test('live sell on take-profit: sell transaction, confirmation from the receipt, real PnL from the BNB received', async () => {
  await openLive();
  w.setPrice(6 / 19_000 * 2.3); // +130% vs the effective entry price
  await run(3);
  let p = positions()[0];
  assert.equal(p.status, 'closing');
  assert.equal(p.close_requested, 'take_profit');
  assert.equal(p.sell_attempts, 1);
  const sell = signed[signed.length - 1]!;
  assert.ok(sell.data.startsWith(SELECTOR.swapExactTokensForETHSupportingFee));
  const words = sell.data.slice(10).match(/.{64}/g)!;
  assert.equal(BigInt('0x' + words[0]), tokenBalance, 'everything is sold');
  assert.match(w.telegramText, /فروش واقعی ارسال شد/);

  // the sell is mined: the router unwrapped 0.03 BNB for the bot
  const sellHash = p.sell_tx as string;
  w.receipts.set(sellHash, receipt(sellHash, 1020, [withdrawalLog(PANCAKE_V2_ROUTER, BNB(0.03), 1020, sellHash)]));
  w.clearTelegram();
  await run(4);
  p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'take_profit');
  assert.ok(Math.abs(p.proceeds_bnb - 0.03) < 1e-9);
  assert.ok(Math.abs(p.pnl_bnb - 0.02) < 1e-9);
  assert.ok(Math.abs(p.pnl_pct - 200) < 1e-6);
  assert.match(w.telegramText, /موقعیت بسته شد/);
  assert.match(w.telegramText, /واقعی/);
});

test('selling first needs the approval when the allowance is missing; the sell follows in a later minute', async () => {
  await openLive();
  allowance = 0n;
  w.setPrice(0.0001); // stop loss
  await run(3);
  let p = positions()[0];
  assert.equal(p.status, 'closing');
  assert.ok(p.approve_tx);
  assert.equal(p.sell_tx, null);
  assert.ok(signed[signed.length - 1]!.data.startsWith(SELECTOR.approve));

  // approval mined; now the sell goes out
  allowance = MAX;
  w.receipts.set(p.approve_tx, receipt(p.approve_tx, 1021, []));
  await run(4);
  p = positions()[0];
  assert.ok(p.sell_tx);
  assert.ok(signed[signed.length - 1]!.data.startsWith(SELECTOR.swapExactTokensForETHSupportingFee));
});

test('/close style manual request sells a live position', async () => {
  await openLive();
  w.db.exec(`UPDATE positions SET close_requested = 'manual'`);
  await run(3);
  assert.equal(positions()[0].status, 'closing');
  assert.equal(positions()[0].close_requested, 'manual');
});

test('a reverted sell is retried with more slippage and, after five failures, one alert (not a flood)', async () => {
  await openLive();
  w.setPrice(0.0001);
  await run(3);
  for (let minute = 4; minute < 16; minute++) {
    const p = positions()[0];
    if (p.sell_tx) w.receipts.set(p.sell_tx, receipt(p.sell_tx, 1030 + minute, [], false));
    await run(minute);
  }
  const p = positions()[0];
  assert.equal(p.status, 'closing');
  assert.ok(p.sell_attempts >= 5);
  const alerts = w.sent.filter((m) => /ناموفق بود/.test(m.text));
  assert.equal(alerts.length, 1, 'alerted once');
  // the fifth attempt accepted any price (minOut 0)
  const sells = signed.filter((t) => t.data.startsWith(SELECTOR.swapExactTokensForETHSupportingFee));
  const minOuts = sells.map((t) => BigInt('0x' + t.data.slice(10).match(/.{64}/g)![1]));
  assert.ok(minOuts[1]! < minOuts[0]!, 'slippage grows with every attempt');
  assert.equal(minOuts[4], 0n);
});

test('buy refused: not enough BNB in the bot wallet -> tracked only, nothing sent', async () => {
  w.balanceWei = 5n * 10n ** 15n; // 0.005 BNB < 0.01 + gas reserve
  await leaderBuysAndCopy();
  assert.equal(sent.length, 0);
  assert.equal(last().mode, 'watch');
  assert.match(w.telegramText, /موجودی BNB کیف پول ربات کافی نیست/);
});

test('buy refused: the swap would fail (honeypot behaviour) - eth_estimateGas catches it before any money moves', async () => {
  estimateFails = 'execution reverted: TransferHelper: TRANSFER_FAILED';
  await leaderBuysAndCopy();
  assert.equal(sent.length, 0, 'nothing was broadcast');
  const rows = positions();
  assert.equal(rows[0].close_reason, 'buy_failed');
  assert.equal(rows[0].status, 'closed');
  assert.equal(rows[1].mode, 'watch');
  assert.match(w.telegramText, /خرید واقعی ارسال نشد/);
  assert.equal(w.db.row<any>(`SELECT COUNT(*) AS n FROM positions WHERE mode = 'live' AND status != 'closed'`).n, 0);
});

test('buy refused: gas price above MAX_GAS_GWEI', async () => {
  gasPriceWei = 6_000_000_000n;
  await leaderBuysAndCopy();
  assert.equal(sent.length, 0);
  assert.match(w.telegramText, /gas price 6\.00 gwei is above the limit/);
});

test('buy refused: the price impact is too high or the pool price disagrees with the market', async () => {
  quoteOut = 10_000n * 10n ** 18n; // half of what the market price implies
  await leaderBuysAndCopy();
  assert.equal(sent.length, 0);
  assert.match(w.telegramText, /اثر قیمتی خرید زیاد است/);
});

test('buy refused: tokens that are not on a PancakeSwap V2 / WBNB pool', async () => {
  w.setPrice(0.0003, TOKEN, { labels: ['v3'] });
  await leaderBuysAndCopy();
  assert.equal(sent.length, 0);
  assert.match(w.telegramText, /فقط برای استخر PancakeSwap V2/);
});

test('buy refused: live mode without a private key never sends anything', async () => {
  w.restore();
  w = liveWorld({ PRIVATE_KEY: undefined });
  await leaderBuysAndCopy();
  assert.equal(sent.length, 0);
  assert.equal(last().mode, 'watch');
  assert.match(w.telegramText, /PRIVATE_KEY/);
});

test('daily buy limit: the second live buy of the day is only tracked', async () => {
  w.restore();
  w = liveWorld({ MAX_DAILY_BUY_BNB: '0.01' });
  const second = addr(0x2222);
  w.setPrice(0.0003, second);
  w.head = 1000;
  await run(0);
  w.head = 1006;
  w.leaderBuys(1, 1004);
  w.leaderBuys(2, 1004, { token: second });
  await run(1);
  assert.deepEqual(positions().map((p) => p.mode).sort(), ['live', 'watch']);
  assert.equal(sent.length, 1);
  assert.match(w.telegramText, /سقف خرید روزانه/);
});

test('the buy transaction reverted on chain: reported, no position kept', async () => {
  await leaderBuysAndCopy();
  w.clearTelegram();
  w.receipts.set(buyHash(), receipt(buyHash(), 1010, [], false));
  await run(2);
  const p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(p.close_reason, 'buy_failed');
  assert.match(w.telegramText, /خرید واقعی ناموفق بود/);
});

test('the buy was never mined (dropped): after the timeout the balance decides; zero tokens = failed', async () => {
  await leaderBuysAndCopy();
  await run(2);
  assert.equal(positions()[0].status, 'opening', 'still waiting within 3 minutes');
  await run(6);
  assert.equal(positions()[0].status, 'closed');
  assert.equal(positions()[0].close_reason, 'buy_failed');
});

test('a dropped hash but tokens arrived anyway: the position is adopted instead of being lost', async () => {
  await leaderBuysAndCopy();
  tokenBalance = 18_000n * 10n ** 18n;
  await run(6);
  assert.equal(positions()[0].status, 'open');
  assert.equal(positions()[0].token_amount, tokenBalance.toString());
});

test('paper mode never touches the signer or sends a transaction', async () => {
  w.restore();
  let created = 0;
  signerFactory.create = async () => {
    created += 1;
    throw new Error('should not be called');
  };
  w = new World(NOW, { TRADE_MODE: 'paper', PRIVATE_KEY: '0x' + '2'.repeat(64) }).install();
  watchWallet(w.db, WALLET, NOW);
  await leaderBuysAndCopy();
  assert.equal(created, 0);
  assert.equal(w.net.count('eth_sendRawTransaction'), 0);
  assert.equal(positions()[0].mode, 'paper');
});

test('transactions can go through a separate private RPC (TX_RPC_URL) while reading uses the normal one', async () => {
  w.restore();
  w = liveWorld({ TX_RPC_URL: 'https://private.test/rpc' });
  const privateSent: string[] = [];
  w.net.on('private.test', (call) => ({ jsonrpc: '2.0', id: call.body.id, result: (privateSent.push(call.body.params[0]), txHash(900)) }));
  await leaderBuysAndCopy();
  assert.equal(privateSent.length, 1);
  assert.equal(sent.length, 0, 'the public node did not get the transaction');
  assert.equal(positions()[0].buy_tx, txHash(900));
});

test('closing a live position whose tokens are gone (sold by hand) just closes it', async () => {
  await openLive();
  tokenBalance = 0n;
  w.setPrice(0.0001);
  await run(3);
  const p = positions()[0];
  assert.equal(p.status, 'closed');
  assert.equal(sent.length, 2, 'no sell was sent');
});

// not part of the user-visible behaviour, but guards the constants used above
test('topics used by the fake node match the production constants', () => {
  assert.equal(withdrawalLog(PANCAKE_V2_ROUTER, 1n, 1, '0x1').topics[0], WITHDRAWAL_TOPIC);
  assert.equal(transferLog(TOKEN, WALLET, BOT, 1n, 1, '0x1').topics[1], addressToTopic(WALLET));
});
