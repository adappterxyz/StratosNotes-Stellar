/**
 * Notes on Stellar testnet (stellar/README.md): where everything lives, and what the contract's codes mean. The
 * contract ids are those of stellar/deployments/testnet.json; v4 takes investors on Base and Solana, v3 on Base only.
 */

export const STELLAR_KEY = 'stellar-testnet';
export const STELLAR_NAME = 'Stellar testnet';

export const CONTRACTS = {
  v4: 'CAIIR3KICS2DPESJYX3Y465X6BUBPYBNSCKAISXI2Z3OUZR6ZHDY3XGV',
  v3: 'CDXLJA56MDM7I2U366BJC3KI5QTGUUPXQCY5CIKWZKGKNVNSXSYFKFN3',
} as const;
export const CURRENT = CONTRACTS.v4;
/** Contracts that pay Solana holders (v4 on). */
export const takesSolana = (contract: string) => contract === CONTRACTS.v4;
export const contractLabel = (contract: string) => (contract === CONTRACTS.v3 ? 'v3' : contract === CONTRACTS.v4 ? 'v4' : 'other');

/** Reflector: crypto (also prices XLM, the collateral), and currencies and gold. */
export const ORACLE = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63';
export const FX_ORACLE = 'CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W';
/** Circle's USDC and native XLM, as Soroban tokens. */
export const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const RPC = 'https://soroban-testnet.stellar.org';
export const PASSPHRASE = 'Test SDF Network ; September 2015';
/** Any funded account: read calls are simulated as if it sent them. */
export const READER = 'GBRBE72PFLWMLNR367W57PDXUBJWNWMKXXITXFKL6VDHKOTSLMXFVLQ7';
export const EXPLORER = 'https://stellar.expert/explorer/testnet';
/** Prices and units on Stellar: 7 decimals; Reflector's prices: 14. */
export const DEC = 7;
export const PRICE_DEC = 14;

/** CCTP: Stellar's domain, the forwarder that calls the note on delivery, and Circle's attestation service. */
export const STELLAR_DOMAIN = 27;
export const FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
export const IRIS = 'https://iris-api-sandbox.circle.com';
export const BASE = {
  domain: 6,
  chainId: 84532,
  rpc: 'https://base-sepolia-rpc.publicnode.com',
  usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  messenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
  transmitter: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
  explorer: 'https://sepolia.basescan.org',
} as const;
/** Circle's CCTP V2 programs on Solana devnet, and devnet USDC (verified: stellar/README.md). */
export const SOL = {
  domain: 5,
  rpc: 'https://api.devnet.solana.com',
  usdc: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  transmitter: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
  minter: 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  explorer: (kind: 'tx' | 'address', id: string) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`,
} as const;

/** What a note can be written on: Reflector's symbols, each from the oracle that has it. */
export const UNDERLYINGS: Array<{ symbol: string; name: string; oracle: 'crypto' | 'fx' }> = [
  { symbol: 'BTC', name: 'Bitcoin', oracle: 'crypto' },
  { symbol: 'ETH', name: 'Ethereum', oracle: 'crypto' },
  { symbol: 'SOL', name: 'Solana', oracle: 'crypto' },
  { symbol: 'XLM', name: 'Stellar lumens', oracle: 'crypto' },
  { symbol: 'XRP', name: 'XRP', oracle: 'crypto' },
  { symbol: 'EUR', name: 'Euro', oracle: 'fx' },
  { symbol: 'GBP', name: 'British pound', oracle: 'fx' },
  { symbol: 'CHF', name: 'Swiss franc', oracle: 'fx' },
  { symbol: 'XAU', name: 'Gold', oracle: 'fx' },
];
export const oracleOf = (symbol: string) =>
  UNDERLYINGS.find((u) => u.symbol === symbol)?.oracle === 'fx' ? FX_ORACLE : ORACLE;

/** The contract's note statuses, by index. */
export const STATUS = ['open', 'live', 'redeemed', 'defaulted', 'cancelled', 'unwinding'] as const;
export type Status = (typeof STATUS)[number];

/** The contract's error codes, in words. */
export const CONTRACT_ERRORS: Record<string, string> = {
  1: 'Those terms are not valid.',
  3: 'The book is closed.',
  4: 'More units than are left.',
  5: 'Too early.',
  6: 'Not at this stage of the note.',
  7: 'A payment is waiting to be funded.',
  9: 'The oracle has no price for that time yet.',
  10: 'The oracle has not published that time yet: try again in a few minutes.',
  11: 'The grace period has not passed.',
  12: 'Nothing to claim.',
  13: 'Not a valid amount.',
  16: 'The attestation was not accepted.',
  17: 'That transfer was not addressed to this contract.',
  18: 'That transfer was already credited.',
  20: 'The collateral covers what is required: no margin call.',
  21: 'The collateral would not cover the initial level.',
  22: 'A margin call is open.',
  23: 'The check is not overdue, or its price is there: run the check instead.',
  24: 'No USDC account on Solana is known for this wallet yet.',
};

/** One readable line for anything that went wrong: the contract's own reason when it refused. */
export function explain(e: unknown): string {
  const text = String((e as { message?: string })?.message ?? e);
  const code = /Error\(Contract, #(\d+)\)/.exec(text)?.[1];
  return code ? (CONTRACT_ERRORS[code] ?? `The contract refused (error ${code}).`) : text.split('\n')[0].slice(0, 220);
}
