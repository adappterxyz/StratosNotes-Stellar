/** A Stellar note in the app's calm words: its status, what comes next, where its underlying stands. */
import type { Mark } from '../lib/story';
import { statusOf, type Coverage, type Note } from './contract';

export type StellarCalm = 'open' | 'running' | 'repaid-early' | 'matured' | 'loss' | 'collateral' | 'cancelled' | 'unwinding';
export const STELLAR_CALM: Record<StellarCalm, string> = {
  open: 'Open to buy',
  running: 'Running',
  'repaid-early': 'Repaid early',
  matured: 'Finished',
  loss: 'Finished below the line',
  collateral: 'Paid from collateral',
  cancelled: 'Cancelled, money back',
  unwinding: 'Unwinding: no price',
};

/** The level of the underlying, % of the starting price (null before the start price). */
export const levelOf = (n: Note) => (n.strike > 0n ? Number((n.last_price * 10000n) / n.strike) / 100 : null);

export function calmOf(n: Note): StellarCalm {
  const s = statusOf(n);
  if (s === 'open') return 'open';
  if (s === 'live') return 'running';
  if (s === 'unwinding') return 'unwinding';
  if (s === 'cancelled') return 'cancelled';
  if (s === 'defaulted') return 'collateral';
  // Redeemed: `next` stays on the check that ended it, so early when that is not the last one.
  if (n.next < n.terms.observations.length - 1) return 'repaid-early';
  const lvl = levelOf(n);
  return lvl !== null && lvl < n.terms.barrier_bps / 100 ? 'loss' : 'matured';
}

/** The next thing that happens, and when: the close of the book, a check, a payment due, a margin call. */
export function nextOf(n: Note, now: number): { label: string; at: number } | null {
  const s = statusOf(n);
  if (n.call_by > 0n && (s === 'live' || s === 'open')) return { label: 'Margin call to cover', at: Number(n.call_by) };
  if (n.pending && (s === 'live' || s === 'unwinding')) return { label: 'Payment due', at: Number(n.due_by) };
  if (s === 'open') return { label: now < Number(n.terms.strike_at) ? 'Book closes' : 'Start price due', at: Number(n.terms.strike_at) };
  if (s === 'live') {
    const at = Number(n.terms.observations[n.next] ?? 0);
    return at ? { label: n.next === n.terms.observations.length - 1 ? 'Last check' : `Check ${n.next + 1}`, at } : null;
  }
  return null;
}

export const marksOf = (n: Note): Mark[] => {
  const lvl = levelOf(n);
  return lvl === null ? [] : [{ sym: n.terms.underlying, pct: lvl, worst: true }];
};

/** Collateral cover, % of the principal (the cap before the strike, the units sold after). */
export function coverOf(n: Note, c: Coverage | null) {
  if (!c) return null;
  const t = n.terms;
  const principal = statusOf(n) === 'open' ? t.unit_price * t.cap : t.unit_price * n.sold;
  const pct = principal > 0n ? Number((c.value * 10000n) / principal) / 100 : null;
  return { pct, short: c.value < c.maintenance, need: t.maintenance_bps / 100, initial: t.initial_bps / 100 };
}
