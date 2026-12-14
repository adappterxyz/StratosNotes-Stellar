/**
 * Circle CCTP between Base Sepolia and Stellar testnet, from the command line (Circle's own contracts on both sides).
 *
 *   npx tsx stellar/scripts/cctp.ts send <amount> <stellar recipient> [extra hex]
 *       burn USDC on Base Sepolia for a recipient on Stellar (a G… account or a C… contract). `extra hex` is carried
 *       to the recipient in the hook data, after the forwarder's own fields (the notes contract reads a note
 *       number and a Stellar address there).
 *   npx tsx stellar/scripts/cctp.ts message <source domain> <tx hash>
 *       the message Circle attests for a burn, and its attestation once it is ready (prints JSON)
 *   npx tsx stellar/scripts/cctp.ts deliver <base tx hash>
 *       wait for Circle's attestation of a burn on Base Sepolia, then hand it to the notes contract
 *       (`subscribe_cctp`): the burner gets its units. Anyone can do this; SOURCE (default sn-issuer) pays the fee.
 *   npx tsx stellar/scripts/cctp.ts receive <stellar tx hash>
 *       wait for Circle's attestation of a burn on Stellar (a payout or a refund), then mint it on Base Sepolia
 *       (`receiveMessage`). Anyone can do this; KEY_FILE pays the gas, the USDC goes to the holder.
 *
 * KEY_FILE (default ../robinhood/.keys/investor1.json) is the Base Sepolia key, never printed. RPC overrides the
 * Base Sepolia RPC.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, erc20Abi, http, parseAbi, parseUnits, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

export const BASE_DOMAIN = 6;
export const STELLAR_DOMAIN = 27;
export const BASE_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const BASE_TOKEN_MESSENGER = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
/** Circle's CctpForwarder on Stellar testnet: mint recipient and destination caller of every transfer to Stellar. */
export const STELLAR_FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
export const BASE_MESSAGE_TRANSMITTER = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';
export const IRIS = 'https://iris-api-sandbox.circle.com';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** The 32-byte payload of a Stellar strkey (G… account or C… contract), as 0x-hex. */
export function strkeyBytes32(key: string): Hex {
  let bits = '';
  for (const ch of key) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error(`not a Stellar address: ${key}`);
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = bits.match(/.{8}/g)!.map((b) => parseInt(b, 2));
  if (bytes.length !== 35) throw new Error(`not a Stellar address: ${key}`);
  return toHex(Uint8Array.from(bytes.slice(1, 33)));
}

/**
 * Hook data the forwarder reads: 24 zero bytes, a version (0) and the length of the recipient, both 4 bytes
 * big-endian, the recipient's strkey as text, then whatever the recipient itself wants to read.
 */
export function forwardHook(recipient: string, extra: Hex = '0x'): Hex {
  const text = new TextEncoder().encode(recipient);
  const head = new Uint8Array(32);
  new DataView(head.buffer).setUint32(28, text.length);
  return `0x${Buffer.from(head).toString('hex')}${Buffer.from(text).toString('hex')}${extra.slice(2)}` as Hex;
}

const messengerAbi = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
]);

/** The message and attestation of a burn, as Circle's attestation service has them (status 'complete' when ready). */
export async function messageOf(sourceDomain: number, tx: string) {
  const r = await fetch(`${IRIS}/v2/messages/${sourceDomain}?transactionHash=${tx}`);
  if (r.status === 404) return null;
  const j = (await r.json()) as { messages?: Array<{ message: Hex; attestation: Hex | 'PENDING'; status: string }> };
  return j.messages?.[0] ?? null;
}

/** Poll Circle until the burn in `tx` is attested (standard transfers wait for the source chain's finality). */
export async function attested(sourceDomain: number, tx: string, log = true) {
  for (let i = 0; ; i++) {
    const m = await messageOf(sourceDomain, tx);
    if (m?.status === 'complete' && m.attestation !== 'PENDING') return m as { message: Hex; attestation: Hex };
    if (log && i % 4 === 0) console.log(`waiting for Circle's attestation (${m?.status ?? 'not seen yet'})`);
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

/** A Base Sepolia wallet from KEY_FILE. */
function baseWallet() {
  const keyFile = process.env.KEY_FILE ?? new URL('../../../robinhood/.keys/investor1.json', import.meta.url).pathname;
  const k = JSON.parse(readFileSync(keyFile, 'utf8'));
  const account = privateKeyToAccount((Array.isArray(k) ? k[0] : k).private_key as Hex);
  const transport = http(process.env.RPC ?? 'https://base-sepolia-rpc.publicnode.com');
  return {
    account,
    pub: createPublicClient({ chain: baseSepolia, transport }),
    wallet: createWalletClient({ account, chain: baseSepolia, transport }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'deliver' && args.length === 1) {
    const record = new URL('../deployments/testnet.json', import.meta.url);
    const notes = process.env.NOTES ?? (existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')).notes : '');
    const m = await attested(BASE_DOMAIN, args[0]);
    const out = execFileSync(
      'stellar',
      ['contract', 'invoke', '--id', notes, '--network', 'testnet', '--source', process.env.SOURCE ?? 'sn-issuer', '--',
        'subscribe_cctp', '--message', m.message.slice(2), '--attestation', m.attestation.slice(2)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    console.log(`delivered: ${out.trim().split('\n').pop()} unit(s) recorded`);
  } else if (cmd === 'receive' && args.length === 1) {
    const { pub, wallet } = baseWallet();
    const m = await attested(STELLAR_DOMAIN, args[0]);
    const hash = await wallet.writeContract({
      address: BASE_MESSAGE_TRANSMITTER,
      abi: parseAbi(['function receiveMessage(bytes message, bytes attestation) returns (bool)']),
      functionName: 'receiveMessage',
      args: [m.message, m.attestation],
    });
    const r = await pub.waitForTransactionReceipt({ hash });
    console.log(JSON.stringify({ tx: hash, status: r.status }));
  } else if (cmd === 'send' && args.length >= 2) {
    const { account, pub, wallet } = baseWallet();
    const amount = parseUnits(args[0], 6);
    const forwarder = strkeyBytes32(STELLAR_FORWARDER);
    const allowance = await pub.readContract({
      address: BASE_USDC,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [account.address, BASE_TOKEN_MESSENGER],
    });
    if (allowance < amount) {
      const h = await wallet.writeContract({
        address: BASE_USDC,
        abi: erc20Abi,
        functionName: 'approve',
        args: [BASE_TOKEN_MESSENGER, amount],
      });
      await pub.waitForTransactionReceipt({ hash: h });
    }
    const hash = await wallet.writeContract({
      address: BASE_TOKEN_MESSENGER,
      abi: messengerAbi,
      functionName: 'depositForBurnWithHook',
      // Standard transfer: finality threshold 2000, no fee.
      args: [amount, STELLAR_DOMAIN, forwarder, BASE_USDC, forwarder, 0n, 2000, forwardHook(args[1], (args[2] ?? '0x') as Hex)],
    });
    const r = await pub.waitForTransactionReceipt({ hash });
    console.log(JSON.stringify({ from: account.address, tx: hash, status: r.status, block: Number(r.blockNumber) }));
  } else if (cmd === 'message' && args.length === 2) {
    console.log(JSON.stringify(await messageOf(Number(args[0]), args[1])));
  } else {
    console.log('commands: send <amount> <stellar recipient> [extra hex] | message <source domain> <tx hash> | deliver <base tx> | receive <stellar tx>');
  }
}
