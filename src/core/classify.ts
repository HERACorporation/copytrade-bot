import { fromUnits, topicToAddress } from '../chain/abi.ts';
import { IGNORED_TOKENS, STABLES, TRANSFER_TOPIC, WBNB, WITHDRAWAL_TOPIC } from '../chain/constants.ts';
import type { Receipt, RpcTx } from '../chain/rpc.ts';
import { lc } from '../util.ts';


export interface Flow {
  wallet: string;
  token: string;
  kind: 'buy' | 'sell';
  amount: bigint; // raw token units received (buy) or sent (sell)
  bnb: number; // BNB paid (buy) or received (sell), native BNB or WBNB
  stableUsd: number; // stable-coin side in USD
  tx: string;
  block: number;
}

function word(data: string): bigint {
  if (!data || data === '0x') return 0n;
  try {
    return BigInt(data.slice(0, 66));
  } catch {
    return 0n;
  }
}

/**
 * Reads one transaction receipt and tells what each watched wallet did with meme-coin tokens:
 *  - buy  = token received AND BNB / WBNB / a stable coin paid in the same transaction
 *  - sell = token sent away AND BNB / WBNB / a stable coin received in the same transaction
 * Plain transfers (airdrops, moves between wallets) have no payment side and are ignored.
 * A transaction that pays for several different tokens at once is ambiguous and is skipped.
 */
export function classifyTx(wallets: ReadonlySet<string>, tx: RpcTx | null, receipt: Receipt): Flow[] {
  if (receipt.status !== '0x1') return [];
  const block = Number(BigInt(receipt.blockNumber));
  const net = new Map<string, Map<string, bigint>>();
  const add = (wallet: string, token: string, delta: bigint): void => {
    let tokens = net.get(wallet);
    if (!tokens) net.set(wallet, (tokens = new Map()));
    tokens.set(token, (tokens.get(token) ?? 0n) + delta);
  };

  let unwrapped = 0n; // WBNB turned into BNB in this transaction
  for (const log of receipt.logs) {
    if (log.removed) continue;
    const token = lc(log.address);
    if (log.topics[0] === WITHDRAWAL_TOPIC && token === WBNB) unwrapped += word(log.data);
    if (log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC) continue; // ERC-20 only (ERC-721 has 4 topics)
    const amount = word(log.data);
    const from = topicToAddress(log.topics[1]!);
    const to = topicToAddress(log.topics[2]!);
    if (wallets.has(to)) add(to, token, amount);
    if (wallets.has(from)) add(from, token, -amount);
  }

  const sender = tx ? lc(tx.from) : '';
  const value = tx && tx.value ? word(tx.value) : 0n;
  const flows: Flow[] = [];

  for (const [wallet, tokens] of net) {
    const isSender = wallet === sender;
    const wbnb = tokens.get(WBNB) ?? 0n;
    let stable = 0n;
    for (const [token, delta] of tokens) if (STABLES.has(token)) stable += delta;

    const paidBnb = (isSender ? value : 0n) + (wbnb < 0n ? -wbnb : 0n);
    const gotBnb = (isSender ? unwrapped : 0n) + (wbnb > 0n ? wbnb : 0n);
    const paidStable = stable < 0n ? -stable : 0n;
    const gotStable = stable > 0n ? stable : 0n;

    const bought = [...tokens].filter(([token, delta]) => !IGNORED_TOKENS.has(token) && delta > 0n);
    const sold = [...tokens].filter(([token, delta]) => !IGNORED_TOKENS.has(token) && delta < 0n);

    if (bought.length === 1 && sold.length === 0 && paidBnb + paidStable > 0n) {
      const [token, amount] = bought[0]!;
      flows.push({ wallet, token, kind: 'buy', amount, bnb: fromUnits(paidBnb, 18), stableUsd: fromUnits(paidStable, 18), tx: receipt.transactionHash, block });
    }
    if (sold.length === 1 && bought.length === 0 && gotBnb + gotStable > 0n) {
      const [token, delta] = sold[0]!;
      flows.push({ wallet, token, kind: 'sell', amount: -delta, bnb: fromUnits(gotBnb, 18), stableUsd: fromUnits(gotStable, 18), tx: receipt.transactionHash, block });
    }
  }
  return flows;
}
