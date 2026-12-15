/**
 * A Stellar note's terms, as the issue flow edits them, and the same note in the app's own words.
 *
 * The contract pays one kind of note: an autocallable with a conditional coupon on one underlying, which the app calls
 * a Phoenix ("Income while it holds"), without memory: a coupon at each check where the price is at or above the
 * coupon line, early repayment at or above the early-repayment line from the first check, and at the end the
 * principal in full at or above the money-back line, and below it either the cut principal in USDC (cash) or the
 * underlying's token on Stellar (physical: unit_price / strike of it a unit, from a reserve the issuer deposits; the
 * tokens of config.ts DELIVERY, v5 on). `paramsOf` writes it as the app's ProductParams, so the app's own preview card, barrier
 * bar, risk reading and "play it through" show a Stellar note exactly as they show any other: the step towards Stellar
 * being one more network of the main issue flow.
 */
import { EXAMPLE_PRODUCTS, FEEDS, isCatalogueSymbol, type ProductParams, type Underlying } from '@sn/core';
import type { Schedule } from '../lib/listing';
import { num, type Note, type Terms } from './contract';
import { deliveryByContract, deliveryOf, ORACLE, oracleOf, UNDERLYINGS, USDC, XLM } from './config';

export interface Draft {
  underlying: string;
  name: string;
  /** USDC per unit: its price, and the principal it pays back. */
  unitPrice: number;
  /** Units on offer. */
  units: number;
  /** % of a unit's price each check pays when at or above the coupon line. */
  couponPct: number;
  couponLinePct: number;
  autocallPct: number;
  moneyBackPct: number;
  checks: number;
  /** Minutes the book stays open; minutes between checks. */
  openMin: number;
  everyMin: number;
  /** XLM locked; null while it follows the cover at issue. */
  xlm: number | null;
  /** What XLM counts for, % of its price (the haircut). */
  haircutPct: number;
  /** Cover required at issue, and below which a margin call opens, % of the principal. */
  initialPct: number;
  maintenancePct: number;
  /** Minutes the issuer has to fund a payment or cover a call. */
  graceMin: number;
  /** Hours a check may wait for its price before anyone can unwind the note. */
  stallHours: number;
  /** Below the money-back line at maturity: the cut principal in USDC, or the underlying's token on Stellar. */
  settlement: 'cash' | 'physical';
}

export const DEFAULT_DRAFT: Draft = {
  underlying: 'BTC',
  name: 'BTC Income Note',
  unitPrice: 0.1,
  units: 20,
  couponPct: 2,
  couponLinePct: 70,
  autocallPct: 105,
  moneyBackPct: 60,
  checks: 3,
  openMin: 60,
  everyMin: 60,
  xlm: null,
  haircutPct: 80,
  initialPct: 150,
  maintenancePct: 120,
  graceMin: 30,
  stallHours: 24,
  settlement: 'cash',
};

/** Whether a note on `symbol` can settle physically: a token on Stellar delivers it. */
export const canDeliver = (symbol: string) => !!deliveryOf(symbol);

/** Reflector records a price every 5 minutes: the book's close and each check sit on that grid. */
export const GRID = 300;

/** The dates the contract will use, from now: the close of the book, then each check. */
export function datesOf(d: Draft, now = Math.floor(Date.now() / 1000)) {
  const strike = Math.ceil((now + d.openMin * 60) / GRID) * GRID;
  const gap = Math.max(GRID, Math.round(d.everyMin / 5) * GRID);
  return { strike, gap, checks: Array.from({ length: d.checks }, (_, i) => strike + gap * (i + 1)) };
}

/** The principal on offer, USDC. */
export const sizeOf = (d: Pick<Draft, 'unitPrice' | 'units'>) => d.unitPrice * d.units;
/** USDC a check pays per unit. */
export const couponOf = (d: Pick<Draft, 'unitPrice' | 'couponPct'>) => (d.unitPrice * d.couponPct) / 100;

/** XLM needed to cover the whole book at the initial level after the haircut, with 5% to spare. */
export function xlmNeeded(d: Draft, xlmUsd: number | null): number | null {
  if (!xlmUsd || !(d.haircutPct > 0)) return null;
  const need = (sizeOf(d) * d.initialPct) / 100 / ((xlmUsd * d.haircutPct) / 100);
  return Math.ceil(need * 1.05 * 10) / 10;
}
/** What the XLM locked counts for, % of the principal, at a price. */
export const coverPct = (d: Draft, xlm: number, xlmUsd: number | null) =>
  xlmUsd && sizeOf(d) > 0 ? ((xlm * xlmUsd * d.haircutPct) / 100 / sizeOf(d)) * 100 : null;

/** Problems that stop the note being issued, in plain words, by the step that sets them. */
export function draftErrors(d: Draft, xlm: number | null, xlmUsd: number | null) {
  const terms: string[] = [];
  const schedule: string[] = [];
  const collateral: string[] = [];
  const pos = (v: number) => Number.isFinite(v) && v > 0;
  if (!Number.isInteger(d.checks) || d.checks < 1 || d.checks > 12) terms.push('Between 1 and 12 checks.');
  if (!(d.couponPct >= 0)) terms.push('The coupon cannot be negative.');
  if (d.moneyBackPct > d.couponLinePct) terms.push('The money-back line is above the coupon line.');
  if (d.autocallPct < d.couponLinePct) terms.push('The early-repayment line is below the coupon line.');
  if (!pos(d.unitPrice)) schedule.push('Set a unit price above zero.');
  if (!Number.isInteger(d.units) || d.units < 1) schedule.push('Offer at least one whole unit.');
  if (!(d.openMin >= 5)) schedule.push('Keep the book open at least 5 minutes.');
  if (!(d.everyMin >= 5)) schedule.push('At least 5 minutes between checks: Reflector records a price every 5 minutes.');
  if (!(d.haircutPct > 0 && d.haircutPct <= 100)) collateral.push('XLM counts for between 1% and 100% of its price.');
  if (!(d.maintenancePct > 0 && d.maintenancePct <= d.initialPct))
    collateral.push('The margin-call level must be above zero and at most the cover at issue.');
  if (!(d.graceMin >= 1)) collateral.push('Give the issuer at least a minute to pay or cover.');
  if (!(d.stallHours > 0)) collateral.push('Set how long a check may wait for its price.');
  const c = xlm !== null ? coverPct(d, xlm, xlmUsd) : null;
  if (xlm === null || !(xlm > 0)) collateral.push(xlmUsd ? 'Lock some XLM.' : "Waiting for XLM's price from Reflector.");
  else if (c !== null && c < d.initialPct)
    collateral.push(
      `${xlm} XLM covers ${c.toFixed(0)}% of the principal after the haircut: the cover at issue is ${d.initialPct}%.`,
    );
  return { terms, schedule, collateral, all: [...terms, ...schedule, ...collateral] };
}

/** An underlying as the app knows it: the catalogue's entry (name, asset class) read from Reflector instead. */
function underlyingOf(symbol: string): Underlying {
  const base = isCatalogueSymbol(symbol) ? FEEDS[symbol] : null;
  return {
    symbol,
    feed: oracleOf(symbol),
    feedChain: 'stellar-testnet',
    minPrice: base?.minPrice ?? 0,
    maxPrice: base?.maxPrice ?? Number.MAX_SAFE_INTEGER,
  };
}

/** The note in the app's terms (see the head of this file). */
export function paramsOf(
  d: Pick<
    Draft,
    'underlying' | 'name' | 'couponPct' | 'couponLinePct' | 'autocallPct' | 'moneyBackPct' | 'checks' | 'initialPct'
  > & { settlement?: Draft['settlement'] },
): ProductParams {
  return {
    ...EXAMPLE_PRODUCTS.phoenix,
    name: d.name,
    underlyings: [underlyingOf(d.underlying)],
    settlement: d.settlement === 'physical' ? 'physical' : 'cash',
    issuePricePct: 100,
    observations: d.checks,
    couponRatePct: d.couponPct,
    couponBarrierPct: d.couponLinePct,
    autocallLevelPct: d.autocallPct,
    autocallFromPeriod: 1,
    knockInBarrierPct: d.moneyBackPct,
    memory: false,
    collateralRatioPct: d.initialPct,
    payouts: 'claim',
  };
}

/** A note on the contract in the issue flow's terms (for its card, its page and "issue another like it"). */
export function draftOf(t: Terms): Draft {
  const unit = num(t.unit_price);
  const obs = t.observations.map(Number);
  return {
    underlying: t.underlying,
    name: `${t.underlying} Income Note`,
    unitPrice: unit,
    units: Number(t.cap),
    couponPct: unit > 0 ? Math.round((num(t.coupon) / unit) * 10000) / 100 : 0,
    couponLinePct: t.coupon_barrier_bps / 100,
    autocallPct: t.autocall_bps / 100,
    moneyBackPct: t.barrier_bps / 100,
    checks: obs.length,
    openMin: 0,
    everyMin: obs.length > 1 ? (obs[1] - obs[0]) / 60 : (obs[0] - Number(t.strike_at)) / 60,
    xlm: num(t.collateral_amount),
    haircutPct: t.haircut_bps / 100,
    initialPct: t.initial_bps / 100,
    maintenancePct: t.maintenance_bps / 100,
    graceMin: Number(t.grace) / 60,
    stallHours: Number(t.stall_after) / 3600,
    settlement: t.delivery ? 'physical' : 'cash',
  };
}
/** The token a note delivers below the money-back line, or null for a cash note. */
export const deliveryOfNote = (t: Pick<Terms, 'delivery'>) =>
  t.delivery ? (deliveryByContract(t.delivery) ?? { contract: t.delivery, code: 'token', asset: '', kind: 'standin' as const }) : null;
/** Tokens a unit delivery would take for a draft at a start price: unit price / start price (7 decimals). */
export const deliveryPerUnit = (d: Pick<Draft, 'unitPrice'>, startUsd: number | null) =>
  startUsd && startUsd > 0 ? d.unitPrice / startUsd : null;
export const noteParams = (n: Note) => paramsOf(draftOf(n.terms));
export const noteSchedule = (n: Note): Schedule => ({
  strikeDate: Number(n.terms.strike_at),
  obsDates: n.terms.observations.map(Number),
});

/** The fields of the contract's `issue(terms)`, as plain values (contract.ts turns them into Soroban values). */
export function contractTerms(d: Draft, issuer: string, xlm: number, now = Math.floor(Date.now() / 1000)) {
  const { strike, checks } = datesOf(d, now);
  const stroops = (x: number) => BigInt(Math.round(x * 1e7));
  const bps = (x: number) => Math.round(x * 100);
  return {
    strike,
    terms: {
      issuer,
      cash: USDC,
      collateral: XLM,
      collateral_amount: stroops(xlm),
      oracle: oracleOf(d.underlying),
      underlying: d.underlying,
      unit_price: stroops(d.unitPrice),
      cap: BigInt(d.units),
      strike_at: BigInt(strike),
      observations: checks.map(BigInt),
      coupon: stroops(couponOf(d)),
      coupon_barrier_bps: bps(d.couponLinePct),
      autocall_bps: bps(d.autocallPct),
      barrier_bps: bps(d.moneyBackPct),
      grace: BigInt(Math.round(d.graceMin * 60)),
      collateral_oracle: ORACLE,
      collateral_asset: 'XLM',
      haircut_bps: bps(d.haircutPct),
      initial_bps: bps(d.initialPct),
      maintenance_bps: bps(d.maintenancePct),
      stall_after: BigInt(Math.round(d.stallHours * 3600)),
      delivery: d.settlement === 'physical' ? (deliveryOf(d.underlying)?.contract ?? null) : null,
    } satisfies Terms,
  };
}

export const underlyingName = (s: string) => UNDERLYINGS.find((u) => u.symbol === s)?.name ?? s;
