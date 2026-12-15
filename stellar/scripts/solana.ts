/**
 * Circle CCTP between Solana devnet and the Stellar notes, from the command line (Circle's own programs on both
 * sides, CCTP V2: MessageTransmitterV2 CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC and TokenMessengerMinterV2
 * CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe, the same ids on devnet and mainnet).
 *
 *   npx tsx stellar/scripts/solana.ts balance
 *       the wallet, its USDC accounts and the associated one payouts go to
 *   npx tsx stellar/scripts/solana.ts send <amount> <note id> <stellar account for collateral>
 *       burn USDC on Solana devnet for a note on Stellar (`deposit_for_burn_with_hook`). The hook names the notes
 *       contract to Circle's forwarder, then the note, the Stellar account and the wallet's associated USDC
 *       account: where the contract will pay coupons, redemption and refunds.
 *   npx tsx stellar/scripts/solana.ts set-payout [account]
 *       name the USDC account the notes contract pays this wallet to (default: its associated one), with the
 *       wallet's ed25519 signature over the contract's payout message (`set_payout`). For a burn that named none
 *       or the wrong one.
 *   npx tsx stellar/scripts/solana.ts deliver <solana tx>
 *       wait for Circle's attestation (source domain 5), then hand it to the notes contract (`subscribe_cctp`).
 *       SOURCE (default sn-issuer) pays the Stellar fee.
 *   npx tsx stellar/scripts/solana.ts receive <stellar tx>
 *       wait for Circle's attestation of a burn on Stellar for Solana, create the recipient's associated USDC
 *       account if it is missing (only when it is this wallet's; a transaction of its own, as `receive_message` is
 *       close to Solana's size limit), then `receive_message` on Solana: the USDC is
 *       minted to that account. Anyone can do this; the wallet pays the fee and the used-nonce rent.
 *
 * SOLANA_KEY (default ~/.config/solana/id.json) is the wallet; its key is read here and never printed.
 * SOLANA_RPC overrides devnet's RPC; NOTES the notes contract (default: deployments/testnet.json).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  type AccountMeta,
} from '@solana/web3.js';
import { STELLAR_DOMAIN, STELLAR_FORWARDER, attested, forwardHook, strkeyBytes32 } from './cctp.ts';

export const SOLANA_DOMAIN = 5;
export const MESSAGE_TRANSMITTER = new PublicKey('CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC');
export const TOKEN_MESSENGER_MINTER = new PublicKey('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe');
export const SOLANA_USDC = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
/** Anchor instruction discriminators, from Circle's v2 IDLs. */
const DEPOSIT_FOR_BURN_WITH_HOOK = [111, 245, 62, 131, 204, 108, 223, 155];
const RECEIVE_MESSAGE = [38, 144, 127, 225, 31, 225, 238, 25];

const pda = (program: PublicKey, ...seeds: (string | Buffer | PublicKey)[]) =>
  PublicKey.findProgramAddressSync(
    seeds.map((s) => (typeof s === 'string' ? Buffer.from(s) : Buffer.isBuffer(s) ? s : s.toBuffer())),
    program,
  )[0];

/** A wallet's associated token account for `mint`. */
export const ata = (owner: PublicKey, mint = SOLANA_USDC) => pda(ATA_PROGRAM, owner, TOKEN_PROGRAM, mint);

/** The notes contract's own data in the hook: note (u32 BE), the Stellar account as text, the payout account. */
export function notesHook(note: number, collateralTo: string, payoutTo: PublicKey): Buffer {
  strkeyBytes32(collateralTo); // checks it is a Stellar address
  const n = Buffer.alloc(4);
  n.writeUInt32BE(note);
  return Buffer.concat([n, Buffer.from(collateralTo), payoutTo.toBuffer()]);
}

const u32le = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64le = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const vec = (b: Buffer) => Buffer.concat([u32le(b.length), b]);
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false): AccountMeta => ({ pubkey, isWritable, isSigner });

/** `deposit_for_burn_with_hook` for a transfer to Stellar: minted to Circle's forwarder, which forwards per the hook. */
export function burnToStellar(owner: PublicKey, from: PublicKey, eventData: PublicKey, amount: bigint, hook: Buffer) {
  const forwarder = Buffer.from(strkeyBytes32(STELLAR_FORWARDER).slice(2), 'hex');
  const data = Buffer.concat([
    Buffer.from(DEPOSIT_FOR_BURN_WITH_HOOK),
    u64le(amount),
    u32le(STELLAR_DOMAIN),
    forwarder, // mint recipient
    forwarder, // destination caller
    u64le(0n), // maximum fee: a standard transfer
    u32le(2000), // minimum finality: finalised
    vec(hook),
  ]);
  const TM = TOKEN_MESSENGER_MINTER;
  return new TransactionInstruction({
    programId: TM,
    data,
    keys: [
      meta(owner, false, true),
      meta(owner, true, true), // event rent payer
      meta(pda(TM, 'sender_authority')),
      meta(from, true),
      meta(pda(TM, 'denylist_account', owner)),
      meta(pda(MESSAGE_TRANSMITTER, 'message_transmitter'), true),
      meta(pda(TM, 'token_messenger')),
      meta(pda(TM, 'remote_token_messenger', String(STELLAR_DOMAIN))),
      meta(pda(TM, 'token_minter')),
      meta(pda(TM, 'local_token', SOLANA_USDC), true),
      meta(SOLANA_USDC, true),
      meta(eventData, true, true),
      meta(MESSAGE_TRANSMITTER),
      meta(TM),
      meta(TOKEN_PROGRAM),
      meta(SystemProgram.programId),
      meta(pda(TM, '__event_authority')),
      meta(TM),
    ],
  });
}

/** Where a CCTP message mints on Solana: the burn body's mint recipient. */
export const mintRecipientOf = (message: Buffer) => new PublicKey(message.subarray(148 + 36, 148 + 68));

/** `receive_message` for a burn on Stellar, with the token messenger's accounts after the transmitter's. */
export async function receiveFromStellar(conn: Connection, payer: PublicKey, message: Buffer, attestation: Buffer) {
  const TM = TOKEN_MESSENGER_MINTER;
  const MT = MESSAGE_TRANSMITTER;
  const tokenMessenger = pda(TM, 'token_messenger');
  const tm = await conn.getAccountInfo(tokenMessenger);
  if (!tm) throw new Error('no token messenger account');
  // TokenMessenger: discriminator 8, denylister, owner, pending owner (32 each), body version 4, bump 1, fee recipient.
  const feeRecipient = new PublicKey(tm.data.subarray(109, 141));
  const remoteToken = message.subarray(148 + 4, 148 + 36); // the burn body's burn token: USDC on Stellar
  const domain = String(message.readUInt32BE(4));
  return new TransactionInstruction({
    programId: MT,
    data: Buffer.concat([Buffer.from(RECEIVE_MESSAGE), vec(message), vec(attestation)]),
    keys: [
      meta(payer, true, true),
      meta(payer, false, true), // caller: the message names no destination caller
      meta(pda(MT, 'message_transmitter_authority', TM)),
      meta(pda(MT, 'message_transmitter')),
      meta(pda(MT, 'used_nonce', message.subarray(12, 44)), true),
      meta(TM),
      meta(SystemProgram.programId),
      meta(pda(MT, '__event_authority')),
      meta(MT),
      // Passed on to the token messenger's handle_receive_finalized_message.
      meta(tokenMessenger),
      meta(pda(TM, 'remote_token_messenger', domain)),
      meta(pda(TM, 'token_minter'), true),
      meta(pda(TM, 'local_token', SOLANA_USDC), true),
      meta(pda(TM, 'token_pair', domain, remoteToken)),
      meta(ata(feeRecipient), true),
      meta(mintRecipientOf(message), true),
      meta(pda(TM, 'custody', SOLANA_USDC), true),
      meta(TOKEN_PROGRAM),
      meta(pda(TM, '__event_authority')),
      meta(TM),
    ],
  });
}

/** Create `owner`'s associated USDC account if it does not exist (the ATA program's CreateIdempotent). */
export const createAtaIdempotent = (payer: PublicKey, owner: PublicKey) =>
  new TransactionInstruction({
    programId: ATA_PROGRAM,
    data: Buffer.from([1]),
    keys: [
      meta(payer, true, true),
      meta(ata(owner), true),
      meta(owner),
      meta(SOLANA_USDC),
      meta(SystemProgram.programId),
      meta(TOKEN_PROGRAM),
    ],
  });

function wallet() {
  const path = (process.env.SOLANA_KEY ?? '~/.config/solana/id.json').replace(/^~/, homedir());
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

const conn = () => new Connection(process.env.SOLANA_RPC ?? 'https://api.devnet.solana.com', 'confirmed');

async function usdcAccounts(c: Connection, owner: PublicKey) {
  const r = await c.getParsedTokenAccountsByOwner(owner, { mint: SOLANA_USDC });
  return r.value
    .map((v) => ({ account: v.pubkey, amount: BigInt(v.account.data.parsed.info.tokenAmount.amount as string) }))
    .sort((a, b) => (b.amount > a.amount ? 1 : -1));
}

function notesContract() {
  if (process.env.NOTES) return process.env.NOTES;
  const record = JSON.parse(readFileSync(new URL('../deployments/testnet.json', import.meta.url), 'utf8'));
  return record.notes as string;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2);
  const c = conn();
  if (cmd === 'balance') {
    const me = wallet().publicKey;
    const accounts = await usdcAccounts(c, me);
    console.log(
      JSON.stringify({
        wallet: me.toBase58(),
        sol: (await c.getBalance(me)) / 1e9,
        usdc: accounts.map((a) => ({ account: a.account.toBase58(), usdc: Number(a.amount) / 1e6 })),
        payout_account: ata(me).toBase58(),
      }),
    );
  } else if (cmd === 'send' && args.length === 3) {
    const kp = wallet();
    const amount = BigInt(Math.round(Number(args[0]) * 1e6));
    const from = (await usdcAccounts(c, kp.publicKey)).find((a) => a.amount >= amount);
    if (!from) throw new Error(`no USDC account of ${kp.publicKey.toBase58()} holds ${args[0]} USDC`);
    const payout = ata(kp.publicKey);
    const notes = notesContract();
    const hook = Buffer.from(forwardHook(notes, `0x${notesHook(Number(args[1]), args[2], payout).toString('hex')}`).slice(2), 'hex');
    const event = Keypair.generate();
    // The payout account first, so a burn can never name an account that cannot exist.
    const tx = new Transaction().add(createAtaIdempotent(kp.publicKey, kp.publicKey), burnToStellar(kp.publicKey, from.account, event.publicKey, amount, hook));
    const sig = await sendAndConfirmTransaction(c, tx, [kp, event]);
    console.log(JSON.stringify({ from: kp.publicKey.toBase58(), burned_from: from.account.toBase58(), payout_account: payout.toBase58(), notes, note: Number(args[1]), tx: sig }));
  } else if (cmd === 'set-payout' && args.length <= 1) {
    const kp = wallet();
    const account = args[0] ? new PublicKey(args[0]) : ata(kp.publicKey);
    if (!(await c.getAccountInfo(account))) throw new Error(`${account.toBase58()} is not an account on devnet`);
    const notes = notesContract();
    const message = Buffer.from(`StratosNotes payout account\ncontract: ${notes}\naccount: ${account.toBuffer().toString('hex')}`);
    // An ed25519 key object from the wallet's 32-byte seed (PKCS#8 prefix for Ed25519).
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(kp.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
    const signature = sign(null, message, key).toString('hex');
    const run = spawnSync(
      'stellar',
      ['contract', 'invoke', '--id', notes, '--network', 'testnet', '--source', process.env.SOURCE ?? 'sn-issuer', '--',
        'set_payout', '--holder', kp.publicKey.toBuffer().toString('hex'), '--account', account.toBuffer().toString('hex'), '--signature', signature],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (run.status !== 0) throw new Error(`set_payout refused: ${run.stderr.trim().split('\n').slice(-3).join(' ')}`);
    const tx = /Signing transaction: ([0-9a-f]{64})/.exec(run.stderr)?.[1];
    console.log(JSON.stringify({ wallet: kp.publicKey.toBase58(), payout_account: account.toBase58(), notes, tx }));
  } else if (cmd === 'deliver' && args.length === 1) {
    const m = await attested(SOLANA_DOMAIN, args[0]);
    const out = execFileSync(
      'stellar',
      ['contract', 'invoke', '--id', notesContract(), '--network', 'testnet', '--source', process.env.SOURCE ?? 'sn-issuer', '--',
        'subscribe_cctp', '--message', m.message.slice(2), '--attestation', m.attestation.slice(2)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    console.log(`delivered: ${out.trim().split('\n').pop()} unit(s) recorded`);
  } else if (cmd === 'receive' && args.length === 1) {
    const kp = wallet();
    const m = await attested(STELLAR_DOMAIN, args[0]);
    const message = Buffer.from(m.message.slice(2), 'hex');
    const to = mintRecipientOf(message);
    // The payout account, if it is missing: a transaction of its own, since receive_message alone is near
    // Solana's 1,232-byte limit.
    if (!(await c.getAccountInfo(to))) {
      if (!to.equals(ata(kp.publicKey))) throw new Error(`the recipient ${to.toBase58()} is not a token account yet`);
      const made = await sendAndConfirmTransaction(c, new Transaction().add(createAtaIdempotent(kp.publicKey, kp.publicKey)), [kp]);
      console.log(JSON.stringify({ created: to.toBase58(), tx: made }));
    }
    const tx = new Transaction().add(await receiveFromStellar(c, kp.publicKey, message, Buffer.from(m.attestation.slice(2), 'hex')));
    const sig = await sendAndConfirmTransaction(c, tx, [kp]);
    const bal = await c.getTokenAccountBalance(to);
    console.log(JSON.stringify({ tx: sig, minted_to: to.toBase58(), balance: bal.value.uiAmountString }));
  } else {
    console.log('commands: balance | set-payout [account] | send <amount> <note id> <stellar account> | deliver <solana tx> | receive <stellar tx>');
  }
}
