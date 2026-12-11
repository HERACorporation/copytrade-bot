// Transaction signing is the only place that needs viem, and it is loaded lazily:
// paper trading never imports it, which keeps the cold start of the Worker small.

export interface LegacyTx {
  chainId: number;
  nonce: number;
  gasPrice: bigint;
  gas: bigint;
  to: string;
  value: bigint;
  data: string;
}

export interface Signer {
  address: string; // lower case
  /** Returns the signed raw transaction (0x...). */
  sign(tx: LegacyTx): Promise<string>;
}

/** Accepts a 64-character hex key with or without 0x. Returns null when it is not one. */
export function normalizeKey(raw: string): string | null {
  const key = raw.trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(key) ? `0x${key.toLowerCase()}` : null;
}

export async function createSigner(rawKey: string): Promise<Signer> {
  const key = normalizeKey(rawKey);
  if (!key) throw new Error('PRIVATE_KEY must be 64 hex characters (with or without 0x)');
  const { privateKeyToAccount } = await import('viem/accounts');
  const account = privateKeyToAccount(key as `0x${string}`);
  return {
    address: account.address.toLowerCase(),
    // BSC takes legacy (type 0) transactions; viem serialises them with the EIP-155 chain id.
    sign: (tx) =>
      account.signTransaction({
        type: 'legacy',
        chainId: tx.chainId,
        nonce: tx.nonce,
        gasPrice: tx.gasPrice,
        gas: tx.gas,
        to: tx.to as `0x${string}`,
        value: tx.value,
        data: tx.data as `0x${string}`,
      } as never),
  };
}

/** Tests replace `create` so no real key or viem is needed. */
export const signerFactory = { create: createSigner };
