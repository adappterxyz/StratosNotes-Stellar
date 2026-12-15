/**
 * Notes on Stellar, for investors (the marketplace's layout): every note of the contract as a card, open ones first,
 * with a switch to the earlier contract (v3) and a way to issue one. Read live from the contract on Stellar testnet.
 */
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useNow } from '../lib/live';
import { StellarNoteCard } from '../components/stellar/NoteCard';
import { CONTRACTS, contractFrom, CURRENT, EXPLORER, explain } from '../stellar/config';
import { useStellarNotes } from '../stellar/hooks';
import { calmOf } from '../stellar/story';

type Show = 'all' | 'open' | 'running' | 'finished';
const SHOW: Array<{ id: Show; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'open', label: 'Open to buy' },
  { id: 'running', label: 'Running' },
  { id: 'finished', label: 'Finished' },
];

export default function Stellar() {
  const [search, setSearch] = useSearchParams();
  const contract = contractFrom(search.get('contract'));
  const now = useNow(1000);
  const [show, setShow] = useState<Show>('all');
  const { notes, error } = useStellarNotes(contract);
  const all = useMemo(
    () =>
      (notes ?? []).map((row) => {
        const c = calmOf(row.n);
        const group: Show =
          c === 'open' && now < Number(row.n.terms.strike_at) ? 'open' : c === 'open' || c === 'running' || c === 'unwinding' ? 'running' : 'finished';
        return { row, group, rank: group === 'open' ? 0 : group === 'running' ? 1 : 2 };
      }),
    [notes, Math.floor(now / 30)], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const counts = { all: all.length, open: 0, running: 0, finished: 0 } as Record<Show, number>;
  for (const x of all) counts[x.group]++;
  const shown = all.filter((x) => show === 'all' || x.group === show).sort((a, b) => a.rank - b.rank || b.row.id - a.row.id);

  return (
    <main className="page market" data-stellar-market>
      <div className="page-head">
        <div>
          <h1>Notes on Stellar</h1>
          <p>
            Notes issued and paid on Stellar testnet, priced by Reflector and backed by XLM the issuer locks. Pay in USDC on
            Stellar, Base or Solana: Circle's CCTP carries it, and pays you back on your own chain.
          </p>
        </div>
        <Link to="/stellar/issue" className="btn primary lg">
          <Plus className="i" />
          Issue a note
        </Link>
      </div>

      <div className="mk-bar">
        <div className="seg" role="radiogroup" aria-label="Show">
          {SHOW.map((s) => (
            <button key={s.id} type="button" role="radio" aria-checked={show === s.id} className={show === s.id ? 'active' : ''} onClick={() => setShow(s.id)}>
              {s.label}
              {notes && <span className="num dim">{counts[s.id]}</span>}
            </button>
          ))}
        </div>
        <div className="seg chain-filter" role="radiogroup" aria-label="Contract">
          {[
            { key: CURRENT, name: 'Current contract' },
            { key: CONTRACTS.v4, name: 'Earlier (v4)' },
            { key: CONTRACTS.v3, name: 'Earlier (v3)' },
          ].map((c) => (
            <button
              key={c.key}
              type="button"
              role="radio"
              aria-checked={contract === c.key}
              className={contract === c.key ? 'active' : ''}
              onClick={() => setSearch(c.key === CURRENT ? {} : { contract: c.key })}
            >
              {c.name}
            </button>
          ))}
        </div>
      </div>

      {error && !notes && (
        <div className="notice err" role="alert">
          Could not read the contract: {explain(error)}
        </div>
      )}
      {notes === undefined ? (
        <div className="nc-grid" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="nc skeleton" />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <div className="empty mk-empty">
          <strong>{notes.length ? 'No notes match.' : 'No notes on this contract yet.'}</strong>
          <Link to="/stellar/issue" className="btn primary">
            Issue a note
          </Link>
        </div>
      ) : (
        <div className="nc-grid">
          {shown.map(({ row }) => (
            <StellarNoteCard key={row.id} row={row} contract={contract} now={now} />
          ))}
        </div>
      )}

      <details className="adv mt-14">
        <summary>How notes on Stellar work, and what they do not do</summary>
        <div className="adv-body stack gap-8 small">
          <p>
            <b>The price.</b> Each check uses the price Reflector recorded for the check's own time, so running a check late
            does not change its result.
          </p>
          <p>
            <b>Nobody runs the note.</b> Fixing the start price, running a check, a margin call and declaring a default are
            open to anyone. The contract has no owner and cannot be upgraded or paused.
          </p>
          <p>
            <b>The collateral is valued.</b> XLM is priced by Reflector and counted after a haircut against the principal.
            Under the margin-call level anyone can open a call; the issuer, or anyone, tops it up in time or the note
            defaults and holders share the XLM, unit for unit.
          </p>
          <p>
            <b>If the oracle stops,</b> anyone can unwind the note: the issuer owes the principal in time, or it defaults. A
            start price that never comes cancels the note and refunds every holder.
          </p>
          <p>
            <b>From Base and Solana.</b> A purchase burns USDC there; Circle attests it (about 20 minutes from Base, under a
            minute from Solana) and anyone delivers it here. On Solana, payouts are minted to the USDC account your burn names:
            your wallet's own.
          </p>
          <p>
            <b>Limits.</b> Testnet only, one kind of note on one underlying, no audit. After a default holders receive the XLM
            itself, on Stellar.
          </p>
          <p className="xs muted">
            Contract{' '}
            <a href={`${EXPLORER}/contract/${contract}`} target="_blank" rel="noreferrer" className="num">
              {contract.slice(0, 6)}…{contract.slice(-4)}
            </a>{' '}
            · Prices: <a href="https://reflector.network" target="_blank" rel="noreferrer">Reflector</a> · Transfers:{' '}
            <a href="https://developers.circle.com/cctp" target="_blank" rel="noreferrer">
              Circle CCTP
            </a>
          </p>
        </div>
      </details>
    </main>
  );
}
