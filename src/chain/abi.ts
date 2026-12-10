// Minimal ABI encoding for the handful of calls the bot makes.
// Selectors were checked against keccak256 of the signatures (see test/abi.test.ts).

export const SELECTOR = {
  approve: '0x095ea7b3',
  allowance: '0xdd62ed3e',
  balanceOf: '0x70a08231',
  decimals: '0x313ce567',
  getAmountsOut: '0xd06ca61f',
  swapExactETHForTokensSupportingFee: '0xb6f9de95',
  swapExactTokensForETHSupportingFee: '0x791ac947',
};

export type AbiArg = { type: 'uint'; value: bigint } | { type: 'address'; value: string } | { type: 'address[]'; value: string[] };

function word(value: bigint): string {
  if (value < 0n || value >= 1n << 256n) throw new Error('uint256 out of range');
  return value.toString(16).padStart(64, '0');
}

function addressWord(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('invalid address');
  return address.slice(2).toLowerCase().padStart(64, '0');
}

export function encodeCall(selector: string, args: AbiArg[] = []): string {
  const head: string[] = [];
  const tail: string[] = [];
  let tailBytes = 0;
  for (const arg of args) {
    if (arg.type === 'uint') head.push(word(arg.value));
    else if (arg.type === 'address') head.push(addressWord(arg.value));
    else {
      head.push(word(BigInt(args.length * 32 + tailBytes)));
      const encoded = word(BigInt(arg.value.length)) + arg.value.map(addressWord).join('');
      tail.push(encoded);
      tailBytes += encoded.length / 2;
    }
  }
  return selector + head.join('') + tail.join('');
}

export function decodeUint(hex: string): bigint {
  if (!hex || hex === '0x') return 0n;
  return BigInt(hex.slice(0, 66));
}

/** Decodes a returned uint256[] (offset, length, items). */
export function decodeUintArray(hex: string): bigint[] {
  const data = hex.slice(2);
  if (data.length < 128) return [];
  const offset = Number(BigInt('0x' + data.slice(0, 64))) * 2;
  const length = Number(BigInt('0x' + data.slice(offset, offset + 64)));
  const out: bigint[] = [];
  for (let i = 0; i < length; i++) {
    const start = offset + 64 + i * 64;
    out.push(BigInt('0x' + data.slice(start, start + 64)));
  }
  return out;
}

export function addressToTopic(address: string): string {
  return '0x' + addressWord(address);
}

export function topicToAddress(topic: string): string {
  return '0x' + topic.slice(-40).toLowerCase();
}

/** Raw token units to a JS number (fine for display and ratios, not for signing). */
export function fromUnits(raw: bigint, decimals: number): number {
  const base = 10n ** BigInt(decimals);
  return Number(raw / base) + Number(raw % base) / Number(base);
}

export function toWei(amount: number): bigint {
  return BigInt(Math.round(amount * 1e9)) * 1_000_000_000n;
}
