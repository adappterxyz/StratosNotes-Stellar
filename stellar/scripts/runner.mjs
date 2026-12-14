#!/usr/bin/env node
/**
 * The check runner of notes.markets on Stellar: moves every note forward when its time has come.
 *
 *   node stellar/scripts/runner.mjs            one pass over every note
 *   node stellar/scripts/runner.mjs --loop     a pass every INTERVAL seconds (default 60)
 *
 * Per note: fix the strike at the strike time, run each check at its time, fund a payment the check found due
 * (only when --fund is given: that is the issuer's money), and declare a default once a payment is past its grace
 * period. Fixing, checking and defaulting are open to anyone: the runner needs no right over the notes, only an
 * account that pays the transaction fees.
 *
 * It drives the Stellar CLI (`stellar`, on PATH), which holds the keys. Environment:
 *   NOTES      the contract id or CLI alias               (default: the id in stellar/deployments/testnet.json)
 *   SOURCE     the CLI identity that signs and pays fees   (default sn-issuer)
 *   NETWORK    testnet or mainnet                          (default testnet)
 *   INTERVAL   seconds between passes with --loop          (default 60)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const here = new URL('.', import.meta.url);
const record = new URL('../deployments/testnet.json', here);
const NOTES = process.env.NOTES ?? (existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')).notes : undefined);
if (!NOTES) throw new Error('set NOTES to the contract id (no stellar/deployments/testnet.json found)');
const SOURCE = process.env.SOURCE ?? 'sn-issuer';
const NETWORK = process.env.NETWORK ?? 'testnet';
const loop = process.argv.includes('--loop');
const fund = process.argv.includes('--fund');
const STATUS = ['open', 'live', 'redeemed', 'defaulted', 'cancelled'];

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

function pass() {
  const now = Math.floor(Date.now() / 1000);
  const count = call('count', [], false);
  for (let id = 1; id <= count; id++) {
    const n = call('note', ['--id', String(id)], false);
    const t = n.terms;
    const tag = `note ${id} (${STATUS[n.status]})`;
    try {
      if (n.status === 0 && now >= t.strike_at) {
        call('fix_strike', ['--id', String(id)]);
        console.log(`${tag}: strike fixed`);
      } else if (n.status === 1 && !n.pending && now >= t.observations[n.next]) {
        call('observe', ['--id', String(id)]);
        const after = call('note', ['--id', String(id)], false);
        console.log(
          `${tag}: check ${n.next + 1} at ${after.last_price} (strike ${after.strike}): ` +
            (after.pending ? `${after.due_per_unit} a unit due by ${new Date(after.due_by * 1000).toISOString()}${after.due_final ? ', redeems the note' : ''}` : 'nothing due'),
        );
      } else if (n.status === 1 && n.pending && fund && now <= n.due_by) {
        call('fund', ['--id', String(id), '--payer', SOURCE]);
        console.log(`${tag}: payment funded`);
      } else if (n.status === 1 && n.pending && now > n.due_by) {
        call('default', ['--id', String(id)]);
        console.log(`${tag}: payment not funded in time: defaulted`);
      }
    } catch (e) {
      console.log(`${tag}: waits (${why(e)})`);
    }
  }
}

for (;;) {
  try {
    pass();
  } catch (e) {
    console.log(`pass failed: ${why(e)}`);
  }
  if (!loop) break;
  await new Promise((r) => setTimeout(r, Number(process.env.INTERVAL ?? 60) * 1000));
}
