#!/usr/bin/env node
/**
 * The check runner of notes.markets on Stellar: moves every note forward when its time has come.
 *
 *   node stellar/scripts/runner.mjs            one pass over every note
 *   node stellar/scripts/runner.mjs --loop     a pass every INTERVAL seconds (default 60)
 *
 * Per note: fix the strike at the strike time, run each check at its time, fund a payment the check found due
 * (only when --fund is given: that is the issuer's money), and declare a default once a payment is past its grace
 * period. It values the collateral on every pass: a margin call when it is under the maintenance level, a top-up
 * (only with --top-up: the issuer's XLM), a default when a call is past its time. A strike or check left without a
 * price for the note's `stall_after` is unwound. With --fund it also keeps a physically settled note's delivery reserve at
 * what delivery below the money-back line would take (unit_price / strike of the underlying's token a unit, for the
 * units sold), from SOURCE's own tokens. Everything but funding and topping up is open to anyone: the
 * runner needs no right over the notes, only an account that pays the transaction fees.
 *
 * It drives the Stellar CLI (`stellar`, on PATH), which holds the keys. Environment:
 *   NOTES      contract ids or CLI aliases, comma-separated (default: the id in stellar/deployments/testnet.json)
 *   SOURCE     the CLI identity that signs and pays fees   (default sn-issuer)
 *   NETWORK    testnet or mainnet                          (default testnet)
 *   INTERVAL   seconds between passes with --loop          (default 60)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const record = new URL('../deployments/testnet.json', here);
const CONTRACTS = (process.env.NOTES ?? (existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')).notes : ''))
  .split(',')
  .map((c) => c.trim())
  .filter(Boolean);
if (!CONTRACTS.length) throw new Error('set NOTES to the contract id (no stellar/deployments/testnet.json found)');
const SOURCE = process.env.SOURCE ?? 'sn-issuer';
const NETWORK = process.env.NETWORK ?? 'testnet';
const loop = process.argv.includes('--loop');
const fund = process.argv.includes('--fund');
const topUp = process.argv.includes('--top-up');
/** The contract the current pass works on. */
let NOTES = CONTRACTS[0];
const STATUS = ['open', 'live', 'redeemed', 'defaulted', 'cancelled', 'unwinding'];

/** Run a contract function. `send` false simulates only (a read). Returns the printed result, parsed. */
function call(fn, args, send = true) {
  const out = execFileSync(
    'stellar',
    ['contract', 'invoke', '--id', NOTES, '--network', NETWORK, '--source', SOURCE, ...(send ? [] : ['--send=no']), '--', fn, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const last = out.trim().split('\n').pop();
  try {
    return JSON.parse(last);
  } catch {
    return last;
  }
}

/** The CLI's error, reduced to the contract's error name when there is one. */
const why = (e) => {
  const text = `${e.stderr ?? ''}${e.message ?? ''}`;
  return /Error\(Contract, #(\d+)\)/.exec(text)?.[0] ?? text.trim().split('\n').slice(-2).join(' ').slice(0, 200);
};

function observe(id, n, tag) {
  call('observe', ['--id', String(id)]);
  const after = call('note', ['--id', String(id)], false);
  console.log(
    `${tag}: check ${n.next + 1} at ${after.last_price} (strike ${after.strike}): ` +
      (after.pending ? `${after.due_per_unit} a unit${BigInt(after.deliver_due ?? 0) > 0n ? ` and ${after.deliver_due} of the token delivered` : ''} due by ${new Date(after.due_by * 1000).toISOString()}${after.due_final ? ', redeems the note' : ''}` : 'nothing due'),
  );
}

/** Value the collateral: open a margin call when it is short, end one it covers again, top it up (--top-up, the
 * issuer's XLM), and declare the default for a call past its time. */
function margin(id, tag, now) {
  let n = call('note', ['--id', String(id)], false);
  if (n.status !== 1) return;
  let c;
  try {
    c = call('coverage', ['--id', String(id)], false);
  } catch (e) {
    console.log(`${tag}: coverage waits (${why(e)})`);
    return;
  }
  const value = BigInt(c.value), maintenance = BigInt(c.maintenance);
  if (n.call_by === 0 && value < maintenance) {
    call('margin_call', ['--id', String(id)]);
    n = call('note', ['--id', String(id)], false);
    console.log(`${tag}: margin call: collateral counts for ${value} of ${maintenance} required, cover by ${new Date(n.call_by * 1000).toISOString()}`);
  } else if (n.call_by !== 0 && value >= maintenance) {
    call('margin_call', ['--id', String(id)]);
    console.log(`${tag}: margin call ended: collateral counts for ${value} of ${maintenance}`);
    return;
  }
  if (n.call_by === 0) return;
  if (topUp && now <= n.call_by) {
    // XLM needed: the shortfall over what one XLM counts for now, plus 5%.
    const perXlm = (value * 10_000_000n) / BigInt(n.terms.collateral_amount);
    const need = ((maintenance - value) * 10_000_000n * 105n) / (perXlm * 100n) + 1n;
    call('top_up', ['--id', String(id), '--from', SOURCE, '--amount', String(need)]);
    console.log(`${tag}: topped up ${need} stroops of XLM`);
  } else if (now > n.call_by) {
    call('default', ['--id', String(id)]);
    console.log(`${tag}: margin call not covered in time: defaulted`);
  }
}

/** --fund: keep a physical note's delivery reserve at what delivery would take (the issuer's tokens). */
function reserve(id, tag) {
  const n = call('note', ['--id', String(id)], false);
  if (n.status !== 1 || !n.terms.delivery || n.reserve === undefined) return;
  const [, need] = call('delivery_need', ['--id', String(id)], false);
  const short = BigInt(need) - BigInt(n.reserve);
  if (short <= 0n) return;
  call('deposit_reserve', ['--id', String(id), '--from', SOURCE, '--amount', String(short)]);
  console.log(`${tag}: delivery reserve topped up by ${short} to ${need}`);
}

function pass() {
  const now = Math.floor(Date.now() / 1000);
  const count = call('count', [], false);
  for (let id = 1; id <= count; id++) {
    const n = call('note', ['--id', String(id)], false);
    const t = n.terms;
    const tag = `${CONTRACTS.length > 1 ? `${NOTES.slice(0, 6)} ` : ''}note ${id} (${STATUS[n.status]})`;
    try {
      const owing = (n.status === 1 || n.status === 5) && n.pending;
      if (n.status === 0 && now >= t.strike_at + t.stall_after && n.sold > 0) {
        try {
          call('fix_strike', ['--id', String(id)]);
          console.log(`${tag}: strike fixed`);
        } catch {
          call('unwind', ['--id', String(id)]);
          console.log(`${tag}: no price for the strike in ${t.stall_after} s: cancelled, holders refunded`);
        }
      } else if (n.status === 0 && now >= t.strike_at) {
        call('fix_strike', ['--id', String(id)]);
        console.log(`${tag}: strike fixed`);
      } else if (n.status === 1 && !n.pending && now >= t.observations[n.next] + t.stall_after) {
        try {
          observe(id, n, tag);
        } catch {
          call('unwind', ['--id', String(id)]);
          console.log(`${tag}: check ${n.next + 1} had no price for ${t.stall_after} s: unwinding, principal owed`);
        }
      } else if (n.status === 1 && !n.pending && now >= t.observations[n.next]) {
        observe(id, n, tag);
      } else if (owing && fund && now <= n.due_by) {
        call('fund', ['--id', String(id), '--payer', SOURCE]);
        console.log(`${tag}: payment funded`);
      } else if (owing && now > n.due_by) {
        call('default', ['--id', String(id)]);
        console.log(`${tag}: payment not funded in time: defaulted`);
      }
      if (n.status === 1) margin(id, tag, now);
      if (fund && n.status <= 1) reserve(id, tag);
    } catch (e) {
      console.log(`${tag}: waits (${why(e)})`);
    }
  }
}

for (;;) {
  for (const c of CONTRACTS) {
    NOTES = c;
    try {
      pass();
    } catch (e) {
      console.log(`${c.slice(0, 6)}: pass failed: ${why(e)}`);
    }
  }
  if (!loop) break;
  await new Promise((r) => setTimeout(r, Number(process.env.INTERVAL ?? 60) * 1000));
}
