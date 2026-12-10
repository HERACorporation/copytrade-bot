import { SELECTOR, decodeUintArray, encodeCall } from './abi.ts';
import { PANCAKE_V2_ROUTER, WBNB, WITHDRAWAL_TOPIC } from './constants.ts';
import type { Receipt } from './rpc.ts';

// PancakeSwap V2 router calls (BSC). Only pairs against WBNB are supported.

export const ROUTER = PANCAKE_V2_ROUTER;
export const MAX_UINT = (1n << 256n) - 1n;

export const quoteCalldata = (amountIn: bigint, path: string[]): string =>
  encodeCall(SELECTOR.getAmountsOut, [{ type: 'uint', value: amountIn }, { type: 'address[]', value: path }]);

/** Last element of the returned amounts array = what the swap pays out. */
export function decodeQuote(hex: string | null): bigint | null {
  if (!hex) return null;
  const amounts = decodeUintArray(hex);
  return amounts.length >= 2 ? amounts[amounts.length - 1]! : null;
}

/** swapExactETHForTokensSupportingFeeOnTransferTokens(amountOutMin, [WBNB, token], to, deadline) */
export const buyCalldata = (minOut: bigint, token: string, to: string, deadline: bigint): string =>
  encodeCall(SELECTOR.swapExactETHForTokensSupportingFee, [
    { type: 'uint', value: minOut },
    { type: 'address[]', value: [WBNB, token] },
    { type: 'address', value: to },
    { type: 'uint', value: deadline },
  ]);

/** swapExactTokensForETHSupportingFeeOnTransferTokens(amountIn, amountOutMin, [token, WBNB], to, deadline) */
export const sellCalldata = (amountIn: bigint, minOut: bigint, token: string, to: string, deadline: bigint): string =>
  encodeCall(SELECTOR.swapExactTokensForETHSupportingFee, [
    { type: 'uint', value: amountIn },
    { type: 'uint', value: minOut },
    { type: 'address[]', value: [token, WBNB] },
    { type: 'address', value: to },
    { type: 'uint', value: deadline },
  ]);

export const approveCalldata = (spender: string, amount: bigint): string =>
  encodeCall(SELECTOR.approve, [{ type: 'address', value: spender }, { type: 'uint', value: amount }]);

export const allowanceCalldata = (owner: string, spender: string): string =>
  encodeCall(SELECTOR.allowance, [{ type: 'address', value: owner }, { type: 'address', value: spender }]);

export const balanceOfCalldata = (owner: string): string => encodeCall(SELECTOR.balanceOf, [{ type: 'address', value: owner }]);

/** BNB paid out to the seller: the router unwraps WBNB (Withdrawal event whose src is the router). */
export function proceedsFromReceipt(receipt: Receipt): bigint {
  let total = 0n;
  for (const log of receipt.logs) {
    if (log.topics[0] !== WITHDRAWAL_TOPIC || log.address.toLowerCase() !== WBNB) continue;
    if (log.topics[1] && '0x' + log.topics[1].slice(-40).toLowerCase() !== ROUTER) continue;
    if (log.data && log.data !== '0x') total += BigInt(log.data.slice(0, 66));
  }
  return total;
}
