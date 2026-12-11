import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SELECTOR, addressToTopic, decodeUint, decodeUintArray, encodeCall, fromUnits, toWei, topicToAddress } from '../src/chain/abi.ts';
import { PANCAKE_V2_ROUTER, TRANSFER_TOPIC, WBNB, WITHDRAWAL_TOPIC } from '../src/chain/constants.ts';
import { ROUTER, approveCalldata, buyCalldata, decodeQuote, proceedsFromReceipt, quoteCalldata, sellCalldata } from '../src/chain/swap.ts';
import { keccak256, selector } from './helpers/keccak.ts';
import { addr } from './helpers/fixtures.ts';

test('keccak256 matches the published test vectors (validates the test helper itself)', () => {
  assert.equal(keccak256(''), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256('abc'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(selector('transfer(address,uint256)'), '0xa9059cbb');
  // a message longer than one 136-byte block
  assert.equal(keccak256('a'.repeat(200)).length, 64);
});

test('function selectors equal keccak256 of their signatures', () => {
  assert.equal(SELECTOR.approve, selector('approve(address,uint256)'));
  assert.equal(SELECTOR.allowance, selector('allowance(address,address)'));
  assert.equal(SELECTOR.balanceOf, selector('balanceOf(address)'));
  assert.equal(SELECTOR.decimals, selector('decimals()'));
  assert.equal(SELECTOR.getAmountsOut, selector('getAmountsOut(uint256,address[])'));
  assert.equal(SELECTOR.swapExactETHForTokensSupportingFee, selector('swapExactETHForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256)'));
  assert.equal(SELECTOR.swapExactTokensForETHSupportingFee, selector('swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)'));
});

test('event topics equal keccak256 of the event signatures', () => {
  assert.equal(TRANSFER_TOPIC, '0x' + keccak256('Transfer(address,address,uint256)'));
  assert.equal(WITHDRAWAL_TOPIC, '0x' + keccak256('Withdrawal(address,uint256)'));
});

test('well-known addresses are lower case, 20 bytes', () => {
  for (const a of [WBNB, PANCAKE_V2_ROUTER]) assert.match(a, /^0x[0-9a-f]{40}$/);
  assert.equal(ROUTER, PANCAKE_V2_ROUTER);
});

test('encodeCall lays out static and dynamic arguments like the Solidity ABI', () => {
  const data = encodeCall(SELECTOR.approve, [
    { type: 'address', value: addr(0xabc) },
    { type: 'uint', value: 1n },
  ]);
  assert.equal(data.length, 2 + 8 + 128);
  assert.equal(data.slice(0, 10), SELECTOR.approve);
  assert.equal(data.slice(10, 74), addr(0xabc).slice(2).padStart(64, '0'));
  assert.equal(data.slice(74), '1'.padStart(64, '0'));

  // getAmountsOut(uint256, address[]): head = value, offset 0x40; tail = length 2 + two addresses
  const quote = quoteCalldata(10n ** 18n, [WBNB, addr(0x1111)]);
  const body = quote.slice(10);
  const words = body.match(/.{64}/g)!;
  assert.equal(quote.slice(0, 10), SELECTOR.getAmountsOut);
  assert.equal(BigInt('0x' + words[0]), 10n ** 18n);
  assert.equal(BigInt('0x' + words[1]), 64n); // offset of the array
  assert.equal(BigInt('0x' + words[2]), 2n); // length
  assert.equal('0x' + words[3]!.slice(24), WBNB);
  assert.equal('0x' + words[4]!.slice(24), addr(0x1111));
  assert.equal(words.length, 5);
});

test('buy and sell calldata carry the right path and offsets', () => {
  const token = addr(0x2222);
  const me = addr(0x3333);
  const buy = buyCalldata(5n, token, me, 99n).slice(10).match(/.{64}/g)!;
  // (uint minOut, address[] path, address to, uint deadline): offset of path = 4*32 = 128
  assert.equal(BigInt('0x' + buy[0]), 5n);
  assert.equal(BigInt('0x' + buy[1]), 128n);
  assert.equal('0x' + buy[2]!.slice(24), me);
  assert.equal(BigInt('0x' + buy[3]), 99n);
  assert.equal(BigInt('0x' + buy[4]), 2n);
  assert.equal('0x' + buy[5]!.slice(24), WBNB);
  assert.equal('0x' + buy[6]!.slice(24), token);

  const sell = sellCalldata(7n, 3n, token, me, 99n);
  assert.equal(sell.slice(0, 10), SELECTOR.swapExactTokensForETHSupportingFee);
  const s = sell.slice(10).match(/.{64}/g)!;
  assert.equal(BigInt('0x' + s[0]), 7n);
  assert.equal(BigInt('0x' + s[1]), 3n);
  assert.equal(BigInt('0x' + s[2]), 160n); // 5 head words
  assert.equal('0x' + s[5 + 1]!.slice(24), token);
  assert.equal('0x' + s[5 + 2]!.slice(24), WBNB);

  assert.equal(approveCalldata(ROUTER, 1n).slice(0, 10), SELECTOR.approve);
});

test('decodeQuote reads the last amount of the returned array', () => {
  const word = (n: bigint): string => n.toString(16).padStart(64, '0');
  const hex = '0x' + word(32n) + word(2n) + word(1000n) + word(123456n);
  assert.deepEqual(decodeUintArray(hex), [1000n, 123456n]);
  assert.equal(decodeQuote(hex), 123456n);
  assert.equal(decodeQuote(null), null);
  assert.equal(decodeQuote('0x'), null);
});

test('decodeUint and address/topic helpers', () => {
  assert.equal(decodeUint('0x'), 0n);
  assert.equal(decodeUint('0x' + 'f'.padStart(64, '0')), 15n);
  const topic = addressToTopic(addr(0xdead));
  assert.equal(topic.length, 66);
  assert.equal(topicToAddress(topic), addr(0xdead));
  assert.throws(() => addressToTopic('0x123'));
});

test('unit conversion', () => {
  assert.equal(fromUnits(1_500_000_000_000_000_000n, 18), 1.5);
  assert.equal(fromUnits(123n, 0), 123);
  assert.equal(toWei(0.01), 10_000_000_000_000_000n);
  assert.equal(toWei(1), 1_000_000_000_000_000_000n);
});

test('proceedsFromReceipt sums only WBNB Withdrawal events from the router', () => {
  const pad = (a: string): string => '0x' + a.slice(2).padStart(64, '0');
  const log = (src: string, amount: bigint, address = WBNB, topic = WITHDRAWAL_TOPIC): any => ({
    address,
    topics: [topic, pad(src)],
    data: '0x' + amount.toString(16).padStart(64, '0'),
  });
  const receipt: any = {
    logs: [log(ROUTER, 5n * 10n ** 17n), log(ROUTER, 10n ** 17n), log(addr(0x9999), 10n ** 18n), log(ROUTER, 10n ** 18n, addr(0x1234)), log(ROUTER, 10n ** 18n, WBNB, TRANSFER_TOPIC)],
  };
  assert.equal(proceedsFromReceipt(receipt), 6n * 10n ** 17n);
});
