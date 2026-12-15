/**
 * Buying from Base and Solana and being paid there, through Circle's CCTP. A purchase burns USDC on the investor's
 * chain with a hook for the note (the forwarder's prefix, then the note's contract, its number, the Stellar account
 * for collateral and, from Solana, the USDC account payouts are minted to); once Circle attests it, anyone delivers
 * it to the contract (subscribe_cctp). A payout is burned on Stellar (claim_remote) and minted on the holder's chain.
 */
import type { Connection, PublicKey, Transaction, TransactionInstruction, Keypair } from '@solana/web3.js';
import { parseAbi, toHex, type Hex } from 'viem';
import { web3, type SolanaProvider, type Web3 } from '../lib/solana';
import { BASE, CURRENT, FORWARDER, IRIS, SOL, STELLAR_DOMAIN } from './config';

// --- The hook ------------------------------------------------------------------------------------------------------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** The 32 bytes a Stellar contract or account key (strkey) stands for. */
export function strkeyBytes(key: string): Uint8Array {
  let bits = '';
  for (const ch of key) bits += B32.indexOf(ch).toString(2).padStart(5, '0');
  return Uint8Array.from(bits.match(/.{8}/g)!.slice(1, 33).map((b) => parseInt(b, 2)));
}
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const textHex = (s: string) => hexOf(new TextEncoder().encode(s));
export const bytesOfHex = (h: string) => Uint8Array.from(h.replace(/^0x/, '').match(/../g)!.map((x) => parseInt(x, 16)));
/** An EVM address left-padded to 32 bytes: how the contract knows a Base holder. */
export const evmBytes32 = (address: string) => bytesOfHex(address.replace(/^0x/, '').padStart(64, '0'));

/** The forwarder's hook (the recipient contract as text), then the note's. */
export const hookFor = (contract: string, id: number, collateralTo: string, payoutTo: Uint8Array | null = null): Hex =>
  `0x${'00'.repeat(28)}${(56).toString(16).padStart(8, '0')}${textHex(contract)}${id.toString(16).padStart(8, '0')}${textHex(collateralTo)}${payoutTo ? hexOf(payoutTo) : ''}`;

export interface Attested {
  message: Hex;
  attestation: Hex;
}
/** Circle's attestation of a burn, once complete. */
export async function attestationOf(domain: number, tx: string): Promise<Attested | null> {
  const r = await fetch(`${IRIS}/v2/messages/${domain}?transactionHash=${tx}`);
  if (!r.ok) return null;
  const m = (await r.json()).messages?.[0];
  return m?.status === 'complete' && m.attestation !== 'PENDING' ? m : null;
}
/** Wait for Circle to attest a burn on Stellar (a payout), up to 20 minutes. */
export async function waitAttested(tx: string, tries = 240): Promise<Attested | null> {
  for (let i = 0; i < tries; i++) {
    await new Promise((x) => setTimeout(x, 5000));
    const m = await attestationOf(STELLAR_DOMAIN, tx).catch(() => null);
    if (m) return m;
  }
  return null;
}

// --- Burns waiting for Circle, kept in this browser so a reload does not lose them ----------------------------------

export interface PendingBurn {
  contract: string;
  note: number;
  tx: string;
  chain: 'base' | 'sol';
  ready: boolean;
}
const KEY = 'sn-stellar-pending';
type Raw = Partial<PendingBurn> & { chain?: string };
function loadPending(): PendingBurn[] {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? '[]') as Raw[]).map((p) => ({
      contract: p.contract ?? CURRENT,
      note: Number(p.note),
      tx: String(p.tx),
      chain: p.chain === 'sol' ? 'sol' : 'base',
      ready: !!p.ready,
    }));
  } catch {
    return [];
  }
}
let pending = loadPending();
const subs = new Set<() => void>();
const save = (next: PendingBurn[]) => {
  pending = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage blocked */
  }
  subs.forEach((f) => f());
};
export const pendingStore = {
  get: () => pending,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => subs.delete(f);
  },
  add: (p: PendingBurn) => save([...pending, p]),
  remove: (tx: string) => save(pending.filter((p) => p.tx !== tx)),
  /** Ask Circle about every burn not yet attested. */
  async refresh() {
    let changed = false;
    const next = await Promise.all(
      pending.map(async (p) => {
        if (p.ready) return p;
        const m = await attestationOf(p.chain === 'sol' ? SOL.domain : BASE.domain, p.tx).catch(() => null);
        if (!m) return p;
        changed = true;
        return { ...p, ready: true };
      }),
    );
    if (changed) save(next);
  },
};

// --- Base Sepolia ---------------------------------------------------------------------------------------------------

export const messengerAbi = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
]);
export const transmitterAbi = parseAbi(['function receiveMessage(bytes message, bytes attestation) returns (bool)']);
/** The forwarder on Stellar as CCTP's mint recipient and destination caller. */
export const forwarder32 = (): Hex => toHex(strkeyBytes(FORWARDER));

// --- Solana devnet --------------------------------------------------------------------------------------------------

interface Sol {
  w: Web3;
  conn: Connection;
  pk: (s: string | Uint8Array) => PublicKey;
}
let sol: Promise<Sol> | null = null;
export const solana = () =>
  (sol ??= web3().then((w) => ({
    w,
    conn: new w.Connection(SOL.rpc, 'confirmed'),
    pk: (s: string | Uint8Array) => new w.PublicKey(s),
  })));

const enc = (s: string) => new TextEncoder().encode(s);
const cat = (...parts: Array<Uint8Array | number[]>) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const le = (n: number | bigint, bytes: 4 | 8) => {
  const b = new Uint8Array(bytes);
  const v = new DataView(b.buffer);
  if (bytes === 4) v.setUint32(0, Number(n), true);
  else v.setBigUint64(0, BigInt(n), true);
  return b;
};
const vecOf = (b: Uint8Array) => cat(le(b.length, 4), b);
const acc = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });

/** Program-derived addresses, seeded by text, keys or bytes. */
function pda(s: Sol, program: string, ...seeds: Array<string | PublicKey | Uint8Array>) {
  const bytes = seeds.map((x) => (typeof x === 'string' ? enc(x) : x instanceof Uint8Array ? x : x.toBytes()));
  return s.w.PublicKey.findProgramAddressSync(bytes, s.pk(program))[0];
}
/** A wallet's associated USDC account: where its payouts are minted. */
export async function payoutAccountOf(owner: string): Promise<PublicKey> {
  const s = await solana();
  return pda(s, SOL.ata, s.pk(owner), s.pk(SOL.token), s.pk(SOL.usdc));
}

/** The associated token program's CreateIdempotent: the payout account, made if it is missing. */
function createAta(s: Sol, payer: PublicKey, owner: PublicKey): TransactionInstruction {
  return new s.w.TransactionInstruction({
    programId: s.pk(SOL.ata),
    data: Uint8Array.from([1]) as never,
    keys: [
      acc(payer, true, true),
      acc(pda(s, SOL.ata, owner, s.pk(SOL.token), s.pk(SOL.usdc)), true),
      acc(owner),
      acc(s.pk(SOL.usdc)),
      acc(s.w.SystemProgram.programId),
      acc(s.pk(SOL.token)),
    ],
  });
}

/** Circle's `deposit_for_burn_with_hook` (discriminator from its v2 IDL), minted to the forwarder on Stellar. */
function burnIx(s: Sol, owner: PublicKey, from: PublicKey, event: PublicKey, amount6: bigint, hook: Uint8Array) {
  const M = SOL.minter;
  const fwd = strkeyBytes(FORWARDER);
  const data = cat([111, 245, 62, 131, 204, 108, 223, 155], le(amount6, 8), le(STELLAR_DOMAIN, 4), fwd, fwd, le(0, 8), le(2000, 4), vecOf(hook));
  return new s.w.TransactionInstruction({
    programId: s.pk(M),
    data: data as never,
    keys: [
      acc(owner, false, true),
      acc(owner, true, true),
      acc(pda(s, M, 'sender_authority')),
      acc(from, true),
      acc(pda(s, M, 'denylist_account', owner)),
      acc(pda(s, SOL.transmitter, 'message_transmitter'), true),
      acc(pda(s, M, 'token_messenger')),
      acc(pda(s, M, 'remote_token_messenger', String(STELLAR_DOMAIN))),
      acc(pda(s, M, 'token_minter')),
      acc(pda(s, M, 'local_token', s.pk(SOL.usdc)), true),
      acc(s.pk(SOL.usdc), true),
      acc(event, true, true),
      acc(s.pk(SOL.transmitter)),
      acc(s.pk(M)),
      acc(s.pk(SOL.token)),
      acc(s.w.SystemProgram.programId),
      acc(pda(s, M, '__event_authority')),
      acc(s.pk(M)),
    ],
  });
}

/** Circle's `receive_message` for a payout burned on Stellar, with the minter's accounts after the transmitter's. */
async function receiveIx(s: Sol, payer: PublicKey, message: Uint8Array, attestation: Uint8Array) {
  const M = SOL.minter;
  const T = SOL.transmitter;
  const info = await s.conn.getAccountInfo(pda(s, M, 'token_messenger'));
  if (!info) throw new Error("Could not read Circle's token messenger on Solana.");
  const feeRecipient = s.pk(Uint8Array.from(info.data.subarray(109, 141)));
  const remoteToken = message.subarray(152, 184);
  const domain = String(new DataView(message.buffer, message.byteOffset).getUint32(4, false));
  return new s.w.TransactionInstruction({
    programId: s.pk(T),
    data: cat([38, 144, 127, 225, 31, 225, 238, 25], vecOf(message), vecOf(attestation)) as never,
    keys: [
      acc(payer, true, true),
      acc(payer, false, true),
      acc(pda(s, T, 'message_transmitter_authority', s.pk(M))),
      acc(pda(s, T, 'message_transmitter')),
      acc(pda(s, T, 'used_nonce', message.subarray(12, 44)), true),
      acc(s.pk(M)),
      acc(s.w.SystemProgram.programId),
      acc(pda(s, T, '__event_authority')),
      acc(s.pk(T)),
      acc(pda(s, M, 'token_messenger')),
      acc(pda(s, M, 'remote_token_messenger', domain)),
      acc(pda(s, M, 'token_minter'), true),
      acc(pda(s, M, 'local_token', s.pk(SOL.usdc)), true),
      acc(pda(s, M, 'token_pair', domain, remoteToken)),
      acc(pda(s, SOL.ata, feeRecipient, s.pk(SOL.token), s.pk(SOL.usdc)), true),
      acc(s.pk(message.subarray(184, 216)), true),
      acc(pda(s, M, 'custody', s.pk(SOL.usdc)), true),
      acc(s.pk(SOL.token)),
      acc(pda(s, M, '__event_authority')),
      acc(s.pk(M)),
    ],
  });
}

/** Sign with the wallet (and any extra keypairs), send, and wait for confirmation. */
async function send(s: Sol, provider: SolanaProvider, payer: PublicKey, tx: Transaction, extra: Keypair[] = []) {
  const { blockhash, lastValidBlockHeight } = await s.conn.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer;
  const signed = await provider.signTransaction(tx);
  for (const k of extra) signed.partialSign(k);
  const sig = await s.conn.sendRawTransaction(signed.serialize());
  const r = await s.conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error('The Solana transaction failed.');
  return sig;
}

/**
 * Buy from Solana: burn `usdc6` (6 decimals) for note `id`, naming the wallet's own USDC account for payouts. The
 * account is created first in the same transaction if it is missing, so the burn can only name one that exists.
 */
export async function buyFromSolana(
  provider: SolanaProvider,
  owner: string,
  contract: string,
  id: number,
  collateralTo: string,
  usdc6: bigint,
): Promise<{ tx: string; payout: string }> {
  const s = await solana();
  const me = s.pk(owner);
  const r = await s.conn.getParsedTokenAccountsByOwner(me, { mint: s.pk(SOL.usdc) });
  const from = r.value
    .map((v) => ({ account: v.pubkey, amount: BigInt(v.account.data.parsed.info.tokenAmount.amount) }))
    .sort((x, y) => (y.amount > x.amount ? 1 : -1))
    .find((x) => x.amount >= usdc6);
  if (!from) throw new Error(`The wallet holds less than ${Number(usdc6) / 1e6} USDC on Solana devnet (Circle's faucet gives some).`);
  const payout = pda(s, SOL.ata, me, s.pk(SOL.token), s.pk(SOL.usdc));
  const event = s.w.Keypair.generate(); // the account Circle's program writes the message to
  const hook = bytesOfHex(hookFor(contract, id, collateralTo, payout.toBytes()));
  const tx = new s.w.Transaction().add(createAta(s, me, me), burnIx(s, me, from.account, event.publicKey, usdc6, hook));
  return { tx: await send(s, provider, me, tx, [event]), payout: payout.toBase58() };
}

/** Mint a payout burned on Stellar into its USDC account on Solana; the account is recreated first if it was closed. */
export async function receiveOnSolana(provider: SolanaProvider, owner: string, m: Attested): Promise<{ tx: string; to: string }> {
  const s = await solana();
  const me = s.pk(owner);
  const message = bytesOfHex(m.message);
  const to = s.pk(message.subarray(184, 216));
  const mine = pda(s, SOL.ata, me, s.pk(SOL.token), s.pk(SOL.usdc));
  // A transaction of its own: receive_message is near Solana's size limit.
  if (!(await s.conn.getAccountInfo(to)) && to.equals(mine)) await send(s, provider, me, new s.w.Transaction().add(createAta(s, me, me)));
  const ix = await receiveIx(s, me, message, bytesOfHex(m.attestation));
  return { tx: await send(s, provider, me, new s.w.Transaction().add(ix)), to: to.toBase58() };
}

/** A Solana wallet's 32 bytes, as the contract knows it. */
export async function solanaBytes(owner: string): Promise<Uint8Array> {
  return (await solana()).pk(owner).toBytes();
}
