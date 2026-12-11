// BNB Smart Chain (chain id 56). All addresses lower case.

export const CHAIN_ID = 56;
export const BLOCK_MS = 450; // average block time

export const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
export const USDT = '0x55d398326f99059ff775485246999027b3197955';
export const USDC = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d';
export const BUSD = '0xe9e7cea3dedca5984780bafc599bd69add087d56';
export const FDUSD = '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409';
export const USD1 = '0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d';
export const DAI = '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3';
const BTCB = '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c';
const ETH = '0x2170ed0880ac9a755fd29b2688956bd959f933f8';
const CAKE_TOKEN = '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82';

export const CAKE = CAKE_TOKEN;

/** Stable coins (18 decimals on BSC), valued at 1 USD. */
export const STABLES = new Set([USDT, USDC, BUSD, FDUSD, USD1, DAI]);
export const QUOTE_TOKENS = new Set([WBNB, ...STABLES]);
/** Never treated as a meme coin. */
export const IGNORED_TOKENS = new Set([...QUOTE_TOKENS, BTCB, ETH, CAKE_TOKEN]);

export const PANCAKE_V2_ROUTER = '0x10ed43c718714eb63d5aa57b78b54704e256024e';

export const BURN_ADDRESSES = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
]);

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const WITHDRAWAL_TOPIC = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
