import { addressToTopic } from '../../src/chain/abi.ts';
import { PANCAKE_V2_ROUTER, TRANSFER_TOPIC, USDT, WBNB, WITHDRAWAL_TOPIC } from '../../src/chain/constants.ts';
import type { Log, Receipt, RpcTx } from '../../src/chain/rpc.ts';

// Builders for chain data (logs / receipts / transactions) used by the monitor and classifier tests.

export const hex = (n: number | bigint): string => '0x' + n.toString(16);
export const word = (n: bigint): string => '0x' + n.toString(16).padStart(64, '0');
export const BNB = (n: number): bigint => BigInt(Math.round(n * 1e6)) * 10n ** 12n;

export function transferLog(token: string, from: string, to: string, amount: bigint, block: number, tx: string, index = 0): Log {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, addressToTopic(from), addressToTopic(to)],
    data: word(amount),
    blockNumber: hex(block),
    transactionHash: tx,
    logIndex: hex(index),
  };
}

export function withdrawalLog(src: string, amount: bigint, block: number, tx: string, index = 1): Log {
  return {
    address: WBNB,
    topics: [WITHDRAWAL_TOPIC, addressToTopic(src)],
    data: word(amount),
    blockNumber: hex(block),
    transactionHash: tx,
    logIndex: hex(index),
  };
}

export function receipt(tx: string, block: number, logs: Log[], ok = true): Receipt {
  return { status: ok ? '0x1' : '0x0', transactionHash: tx, blockNumber: hex(block), logs };
}

export function rpcTx(hash: string, from: string, valueWei: bigint, to: string = PANCAKE_V2_ROUTER): RpcTx {
  return { hash, from, to, value: hex(valueWei) };
}

export const txHash = (n: number): string => '0x' + n.toString(16).padStart(64, '0');
export { PANCAKE_V2_ROUTER, USDT, WBNB };
