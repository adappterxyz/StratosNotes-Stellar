#!/usr/bin/env node
/**
 * Issue a short demonstration note on Stellar testnet, so the whole life of a note fits in under an hour.
 *
 *   node stellar/scripts/issue.mjs                 book open 50 minutes, then two checks 10 minutes apart
 *   OPEN=1500 GAP=600 CHECKS=3 node stellar/scripts/issue.mjs
 *
 * Environment (all optional):
 *   SOURCE     the issuer's CLI identity (default sn-issuer); it needs XLM for the collateral and the fee
 *   OPEN       seconds the book stays open (default 3000: long enough for a purchase from Base, which waits about
 *              20 minutes for Circle's attestation)
 *   GAP        seconds between checks (default 600; Reflector prices every 300)
 *   CHECKS     how many checks, the last being maturity (default 2)
 *   UNIT       USDC a unit (default 0.1)     CAP      units for sale (default 20)
 *   COUPON     USDC a unit a check (default 0.005)
 *   COLLATERAL XLM locked (default 100)      GRACE    seconds to fund a payment (default 900)
 *   UNDERLYING a Reflector symbol (default BTC)
 *   NOTES      the contract (default: stellar/deployments/testnet.json)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const d = JSON.parse(readFileSync(new URL('../deployments/testnet.json', import.meta.url), 'utf8'));
const env = (k, v) => process.env[k] ?? v;
const stroops = (x) => String(Math.round(Number(x) * 1e7));
const source = env('SOURCE', 'sn-issuer');
const stellar = (...a) => execFileSync('stellar', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const gap = Number(env('GAP', 600));
// On Reflector's 300-second grid, so each check has a price recorded for exactly its time.
const strikeAt = Math.ceil((Date.now() / 1000 + Number(env('OPEN', 3000))) / 300) * 300;
const terms = {
  issuer: stellar('keys', 'address', source),
  cash: d.cash,
  collateral: d.collateral,
  collateral_amount: stroops(env('COLLATERAL', 100)),
  oracle: d.oracle,
  underlying: env('UNDERLYING', 'BTC'),
  unit_price: stroops(env('UNIT', 0.1)),
  cap: Number(env('CAP', 20)),
  strike_at: strikeAt,
  observations: Array.from({ length: Number(env('CHECKS', 2)) }, (_, i) => strikeAt + gap * (i + 1)),
  coupon: stroops(env('COUPON', 0.005)),
  coupon_barrier_bps: 7000,
  autocall_bps: 20000,
  barrier_bps: 6000,
  grace: Number(env('GRACE', 900)),
};
const id = stellar('contract', 'invoke', '--id', env('NOTES', d.notes), '--network', 'testnet', '--source', source, '--',
  'issue', '--terms', JSON.stringify(terms));
console.log(`note ${id.split('\n').pop()} issued: book open until ${new Date(strikeAt * 1000).toISOString()}, checks every ${gap} s after`);
