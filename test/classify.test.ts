import assert from 'node:assert/strict';
import { test } from 'node:test';
import { USDT, WBNB } from '../src/chain/constants.ts';
import { classifyTx } from '../src/core/classify.ts';
import { addr } from './helpers/fixtures.ts';
import { BNB, PANCAKE_V2_ROUTER, receipt, rpcTx, transferLog, txHash, withdrawalLog } from './helpers/chain.ts';

const W = addr(0xbbbb); // watched wallet
const wallets = new Set([W]);
const PAIR = addr(0xaaaa);
const A = addr(0x1111); // meme coin
const B = addr(0x2222);
const H = txHash(1);

test('buying with BNB: token arrives, BNB value is the price', () => {
  const r = receipt(H, 100, [transferLog(A, PAIR, W, 5_000n * 10n ** 18n, 100, H)]);
  const flows = classifyTx(wallets, rpcTx(H, W, BNB(0.5)), r);
  assert.equal(flows.length, 1);
  assert.equal(flows[0]!.kind, 'buy');
  assert.equal(flows[0]!.token, A);
  assert.equal(flows[0]!.wallet, W);
  assert.equal(flows[0]!.amount, 5_000n * 10n ** 18n);
  assert.equal(flows[0]!.bnb, 0.5);
  assert.equal(flows[0]!.block, 100);
  assert.equal(flows[0]!.tx, H);
});

test('buying with WBNB (the wallet pays WBNB itself)', () => {
  const r = receipt(H, 100, [transferLog(WBNB, W, PAIR, BNB(1.25), 100, H, 0), transferLog(A, PAIR, W, 77n, 100, H, 1)]);
  const flows = classifyTx(wallets, rpcTx(H, W, 0n), r);
  assert.equal(flows.length, 1);
  assert.equal(flows[0]!.kind, 'buy');
  assert.equal(flows[0]!.bnb, 1.25);
});

test('buying with a stable coin reports USD, not BNB', () => {
  const r = receipt(H, 100, [transferLog(USDT, W, PAIR, 300n * 10n ** 18n, 100, H, 0), transferLog(A, PAIR, W, 77n, 100, H, 1)]);
  const flows = classifyTx(wallets, rpcTx(H, W, 0n), r);
  assert.equal(flows.length, 1);
  assert.equal(flows[0]!.bnb, 0);
  assert.equal(flows[0]!.stableUsd, 300);
});

test('selling for BNB: the router unwraps WBNB (Withdrawal) and the wallet is the sender', () => {
  const r = receipt(H, 101, [transferLog(A, W, PAIR, 40n, 101, H, 0), withdrawalLog(PANCAKE_V2_ROUTER, BNB(0.9), 101, H, 1)]);
  const flows = classifyTx(wallets, rpcTx(H, W, 0n), r);
  assert.equal(flows.length, 1);
  assert.equal(flows[0]!.kind, 'sell');
  assert.equal(flows[0]!.amount, 40n);
  assert.equal(flows[0]!.bnb, 0.9);
});

test('selling for WBNB or a stable received directly', () => {
  const asWbnb = classifyTx(wallets, rpcTx(H, W, 0n), receipt(H, 101, [transferLog(A, W, PAIR, 40n, 101, H, 0), transferLog(WBNB, PAIR, W, BNB(0.3), 101, H, 1)]));
  assert.equal(asWbnb[0]!.kind, 'sell');
  assert.equal(asWbnb[0]!.bnb, 0.3);
  const asStable = classifyTx(wallets, rpcTx(H, W, 0n), receipt(H, 101, [transferLog(A, W, PAIR, 40n, 101, H, 0), transferLog(USDT, PAIR, W, 120n * 10n ** 18n, 101, H, 1)]));
  assert.equal(asStable[0]!.stableUsd, 120);
});

test('a Withdrawal in a transaction sent by somebody else does not count as the wallet\'s proceeds', () => {
  // wallet W only had its tokens moved by a third party sender; no payment reaches W
  const r = receipt(H, 101, [transferLog(A, W, PAIR, 40n, 101, H, 0), withdrawalLog(PANCAKE_V2_ROUTER, BNB(0.9), 101, H, 1)]);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, addr(0x9999), 0n), r), []);
});

test('plain transfers (no payment side) are ignored, in both directions', () => {
  const incoming = receipt(H, 100, [transferLog(A, addr(0x7777), W, 5n, 100, H)]);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, addr(0x7777), 0n), incoming), []);
  const outgoing = receipt(H, 100, [transferLog(A, W, addr(0x7777), 5n, 100, H)]);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, W, 0n), outgoing), []);
});

test('swaps between ignored tokens (WBNB <-> stable) are not meme-coin trades', () => {
  const r = receipt(H, 100, [transferLog(USDT, W, PAIR, 50n * 10n ** 18n, 100, H, 0), transferLog(WBNB, PAIR, W, BNB(0.1), 100, H, 1)]);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, W, 0n), r), []);
});

test('a transaction swapping two different meme coins at once is ambiguous and skipped', () => {
  const r = receipt(H, 100, [transferLog(A, W, PAIR, 5n, 100, H, 0), transferLog(B, PAIR, W, 9n, 100, H, 1)]);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, W, BNB(0.1)), r), []);
});

test('failed transactions and removed (re-orged) logs are ignored', () => {
  const failed = receipt(H, 100, [transferLog(A, PAIR, W, 5n, 100, H)], false);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, W, BNB(0.5)), failed), []);
  const removed = receipt(H, 100, [{ ...transferLog(A, PAIR, W, 5n, 100, H), removed: true }]);
  assert.deepEqual(classifyTx(wallets, rpcTx(H, W, BNB(0.5)), removed), []);
});

test('NFT transfers (4 topics) and unknown transactions do not crash', () => {
  const nft = { ...transferLog(A, PAIR, W, 5n, 100, H), topics: [...transferLog(A, PAIR, W, 5n, 100, H).topics, '0x01'] };
  assert.deepEqual(classifyTx(wallets, rpcTx(H, W, BNB(0.5)), receipt(H, 100, [nft])), []);
  // tx lookup failed (null): a BNB buy cannot be priced, so nothing is reported
  assert.deepEqual(classifyTx(wallets, null, receipt(H, 100, [transferLog(A, PAIR, W, 5n, 100, H)])), []);
});

test('two watched wallets in one transaction are reported separately', () => {
  const W2 = addr(0xcccc);
  const r = receipt(H, 100, [transferLog(A, PAIR, W, 5n, 100, H, 0), transferLog(A, PAIR, W2, 6n, 100, H, 1), transferLog(WBNB, W2, PAIR, BNB(0.2), 100, H, 2)]);
  const flows = classifyTx(new Set([W, W2]), rpcTx(H, W, BNB(0.4)), r);
  assert.equal(flows.length, 2);
  assert.equal(flows.find((f) => f.wallet === W)!.bnb, 0.4);
  assert.equal(flows.find((f) => f.wallet === W2)!.bnb, 0.2);
});
