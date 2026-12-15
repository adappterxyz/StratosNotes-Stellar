/**
 * The notes contract on Stellar: typed reads (simulated, so they cost nothing and need no wallet) and writes signed
 * by the connected Stellar wallet. Every value comes back as the contract gives it: amounts in 7-decimal units
 * (bigint), prices in Reflector's 14 decimals, times in unix seconds.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { DEC, PASSPHRASE, PRICE_DEC, READER, RPC, STATUS, type Status } from './config';
import { loadSdk, type Sdk } from './sdk';
import { stellarSigner } from './wallet';

export interface Terms {
  issuer: string;
  cash: string;
  collateral: string;
  collateral_amount: bigint;
  oracle: string;
  underlying: string;
  unit_price: bigint;
  cap: bigint;
  strike_at: bigint;
  observations: bigint[];
  coupon: bigint;
  coupon_barrier_bps: number;
  autocall_bps: number;
  barrier_bps: number;
  grace: bigint;
  collateral_oracle: string;
  collateral_asset: string;
  haircut_bps: number;
  initial_bps: number;
  maintenance_bps: number;
  stall_after: bigint;
  /** v5: the token delivered below the money-back line at maturity; null for a cash note (absent before v5). */
  delivery?: string | null;
}
export interface Note {
  terms: Terms;
  status: number;
  sold: bigint;
  strike: bigint;
  strike_time: bigint;
  next: number;
  due_per_unit: bigint;
  due_final: boolean;
  due_by: bigint;
  pending: boolean;
  paid_per_unit: bigint;
  proceeds: bigint;
  last_price: bigint;
  last_price_time: bigint;
  call_by: bigint;
  /** v5, physical settlement: tokens a unit the pending payment delivers, delivered so far a unit, the reserve. */
  deliver_due?: bigint;
  delivered_per_unit?: bigint;
  reserve?: bigint;
}
export interface Coverage {
  value: bigint;
  initial: bigint;
  maintenance: bigint;
  price: bigint;
  price_time: bigint;
  call_by: bigint;
}
export interface Position {
  units: bigint;
  seen: bigint;
  collateral_claimed: boolean;
  carry: bigint;
  collateral_to?: string | null;
  delivery_claimed?: boolean;
}

/** Who holds units: a Stellar account, or an address on another chain by its CCTP domain (32 bytes). */
export type Holder = { kind: 'stellar'; address: string } | { kind: 'remote'; domain: number; bytes: Uint8Array };

export const statusOf = (n: Pick<Note, 'status'>): Status => STATUS[n.status] ?? 'open';
/** A 7-decimal amount as a number. */
export const num = (v: bigint | number, d = DEC) => Number(v) / 10 ** d;
export const price = (v: bigint | number) => num(v, PRICE_DEC);

let server: any = null;
async function ctx(): Promise<{ S: Sdk; server: any }> {
  const S = await loadSdk();
  server ??= new S.rpc.Server(RPC);
  return { S, server };
}

/** Values the contract takes, built with the SDK. */
export const val = {
  u32: (S: Sdk, n: number) => S.nativeToScVal(n, { type: 'u32' }),
  u64: (S: Sdk, n: number | bigint) => S.nativeToScVal(BigInt(n), { type: 'u64' }),
  i128: (S: Sdk, n: number | bigint) => S.nativeToScVal(BigInt(n), { type: 'i128' }),
  addr: (S: Sdk, a: string) => new S.Address(a).toScVal(),
  sym: (S: Sdk, s: string) => S.xdr.ScVal.scvSymbol(s),
  bytes: (S: Sdk, b: Uint8Array) => S.xdr.ScVal.scvBytes(b),
  holder: (S: Sdk, h: Holder) =>
    h.kind === 'stellar'
      ? S.xdr.ScVal.scvVec([val.sym(S, 'Stellar'), val.addr(S, h.address)])
      : S.xdr.ScVal.scvVec([val.sym(S, 'Remote'), val.u32(S, h.domain), val.bytes(S, h.bytes)]),
  /** A contract struct: a map keyed by its field names, in order. */
  struct: (S: Sdk, fields: Record<string, unknown>) =>
    S.xdr.ScVal.scvMap(
      Object.keys(fields)
        .sort()
        .map((k) => new S.xdr.ScMapEntry({ key: val.sym(S, k), val: fields[k] })),
    ),
};
export type Arg = (S: Sdk) => unknown;

async function txFor(S: Sdk, srv: any, source: string, contract: string, fn: string, args: unknown[]) {
  const account = await srv.getAccount(source);
  return new S.TransactionBuilder(account, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(new S.Contract(contract).call(fn, ...args))
    .setTimeout(120)
    .build();
}

/** A read: the call simulated as if READER sent it. */
export async function read<T = any>(contract: string, fn: string, ...args: Arg[]): Promise<T> {
  const { S, server: srv } = await ctx();
  const sim = await srv.simulateTransaction(await txFor(S, srv, READER, contract, fn, args.map((a) => a(S))));
  if (S.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return S.scValToNative(sim.result.retval) as T;
}

/** A write, signed by the connected Stellar wallet: resolves with the transaction hash once it is confirmed. */
export async function write(contract: string, fn: string, ...args: Arg[]): Promise<string> {
  const signer = stellarSigner();
  if (!signer) throw new Error('Connect a Stellar wallet first.');
  const { S, server: srv } = await ctx();
  const prepared = await srv.prepareTransaction(await txFor(S, srv, signer.address, contract, fn, args.map((a) => a(S))));
  const signedXdr = await signer.sign(prepared.toXDR());
  const sent = await srv.sendTransaction(S.TransactionBuilder.fromXDR(signedXdr, PASSPHRASE));
  if (sent.status === 'ERROR') throw new Error('The network refused the transaction.');
  for (let i = 0; i < 40; i++) {
    const r = await srv.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return sent.hash as string;
    if (r.status === 'FAILED') throw new Error('The transaction failed.');
    await new Promise((x) => setTimeout(x, 1500));
  }
  throw new Error('The transaction was not confirmed in time.');
}

export const a = {
  u32: (n: number): Arg => (S) => val.u32(S, n),
  u64: (n: number | bigint): Arg => (S) => val.u64(S, n),
  i128: (n: number | bigint): Arg => (S) => val.i128(S, n),
  addr: (s: string): Arg => (S) => val.addr(S, s),
  bytes: (b: Uint8Array): Arg => (S) => val.bytes(S, b),
  holder: (h: Holder): Arg => (S) => val.holder(S, h),
  raw: (f: (S: Sdk) => unknown): Arg => f,
};

/** The latest price an oracle has for a symbol (Reflector's `Other` asset), in USD, or null. */
export async function lastPrice(oracle: string, symbol: string): Promise<number | null> {
  const p = await read<{ price: bigint } | null>(
    oracle,
    'lastprice',
    a.raw((S) => S.xdr.ScVal.scvVec([val.sym(S, 'Other'), val.sym(S, symbol)])),
  ).catch(() => null);
  return p ? price(p.price) : null;
}

export interface NoteRow {
  id: number;
  n: Note;
  /** The collateral against the principal; null when XLM's price is stale, or the note has ended. */
  cover: Coverage | null;
}

/** Every note of a contract, newest first. */
export async function readNotes(contract: string): Promise<NoteRow[]> {
  const count = await read<number>(contract, 'count');
  const ids = Array.from({ length: count }, (_, i) => count - i);
  return Promise.all(ids.map((id) => readNote(contract, id)));
}
export async function readNote(contract: string, id: number): Promise<NoteRow> {
  const n = await read<Note>(contract, 'note', a.u32(id));
  const cover =
    n.status === 0 || n.status === 1 ? await read<Coverage>(contract, 'coverage', a.u32(id)).catch(() => null) : null;
  return { id, n, cover };
}

/** A holder's units and what they can claim now: cash, collateral, and (v5) delivered tokens. */
export async function readMine(contract: string, id: number, h: Holder) {
  const [pos, owed, delivered] = await Promise.all([
    read<Position>(contract, 'position', a.u32(id), a.holder(h)),
    read<[bigint, bigint]>(contract, 'claimable', a.u32(id), a.holder(h)),
    read<bigint>(contract, 'deliverable', a.u32(id), a.holder(h)).catch(() => 0n),
  ]);
  return { units: pos.units, cash: owed[0], collateral: owed[1], delivered: BigInt(delivered), collateralTo: pos.collateral_to ?? null };
}

/** v5: the tokens delivery below the money-back line would take, [a unit, for the units sold] (0 before the strike). */
export const readDeliveryNeed = (contract: string, id: number) =>
  read<[bigint, bigint]>(contract, 'delivery_need', a.u32(id)).then(([u, t]) => [BigInt(u), BigInt(t)] as const);

/** Whether an account can hold a classic asset ("CODE:ISSUER"): native always, else it needs a trustline. */
export async function hasTrustline(asset: string, account: string): Promise<boolean> {
  if (asset === 'native' || !asset.includes(':')) return true;
  const [code, issuer] = asset.split(':');
  const r = await fetch(`https://horizon-testnet.stellar.org/accounts/${account}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
  return !!r?.balances?.some((b: any) => b.asset_code === code && b.asset_issuer === issuer);
}

/** Add a trustline for a classic asset ("CODE:ISSUER") to the connected Stellar account, signed in the wallet. */
export async function addTrustline(asset: string): Promise<string> {
  const signer = stellarSigner();
  if (!signer) throw new Error('Connect a Stellar wallet first.');
  const { S, server: srv } = await ctx();
  const [code, issuer] = asset.split(':');
  const account = await srv.getAccount(signer.address);
  const tx = new S.TransactionBuilder(account, { fee: '100000', networkPassphrase: PASSPHRASE })
    .addOperation(S.Operation.changeTrust({ asset: new S.Asset(code, issuer) }))
    .setTimeout(120)
    .build();
  const signedXdr = await signer.sign(tx.toXDR());
  const sent = await srv.sendTransaction(S.TransactionBuilder.fromXDR(signedXdr, PASSPHRASE));
  if (sent.status === 'ERROR') throw new Error('The network refused the transaction.');
  for (let i = 0; i < 40; i++) {
    const r = await srv.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return sent.hash as string;
    if (r.status === 'FAILED') throw new Error('The transaction failed.');
    await new Promise((x) => setTimeout(x, 1500));
  }
  throw new Error('The transaction was not confirmed in time.');
}

/** A token balance (a classic asset's contract, or XLM's): 0 when the account has no trustline. */
export const tokenBalance = (token: string, account: string) =>
  read<bigint>(token, 'balance', a.addr(account)).then(BigInt).catch(() => 0n);

/** Issue a note: the terms as the contract's struct, signed by the connected wallet (the issuer). */
export function issueNote(contract: string, t: Terms): Promise<string> {
  return write(
    contract,
    'issue',
    a.raw((S) =>
      val.struct(S, {
        issuer: val.addr(S, t.issuer),
        cash: val.addr(S, t.cash),
        collateral: val.addr(S, t.collateral),
        collateral_amount: val.i128(S, t.collateral_amount),
        oracle: val.addr(S, t.oracle),
        underlying: val.sym(S, t.underlying),
        unit_price: val.i128(S, t.unit_price),
        cap: val.u64(S, t.cap),
        strike_at: val.u64(S, t.strike_at),
        observations: S.xdr.ScVal.scvVec(t.observations.map((o) => val.u64(S, o))),
        coupon: val.i128(S, t.coupon),
        coupon_barrier_bps: val.u32(S, t.coupon_barrier_bps),
        autocall_bps: val.u32(S, t.autocall_bps),
        barrier_bps: val.u32(S, t.barrier_bps),
        grace: val.u64(S, t.grace),
        collateral_oracle: val.addr(S, t.collateral_oracle),
        collateral_asset: val.sym(S, t.collateral_asset),
        haircut_bps: val.u32(S, t.haircut_bps),
        initial_bps: val.u32(S, t.initial_bps),
        maintenance_bps: val.u32(S, t.maintenance_bps),
        stall_after: val.u64(S, t.stall_after),
        // Option<Address>: void for a cash note.
        delivery: t.delivery ? val.addr(S, t.delivery) : S.xdr.ScVal.scvVoid(),
      }),
    ),
  );
}
