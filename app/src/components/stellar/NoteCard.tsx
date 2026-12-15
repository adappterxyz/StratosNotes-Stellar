/** A Stellar note as a marketplace card (components/NoteCard.tsx's markup): the whole card opens the note. */
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { countdown, plainName, productTag } from '../../lib/story';
import { AssetStack } from '../AssetIcon';
import { BarrierBar } from '../BarrierBar';
import { factsOf, rateOf } from '../NoteCard';
import { CURRENT } from '../../stellar/config';
import { num, type NoteRow } from '../../stellar/contract';
import { calmOf, coverOf, marksOf, nextOf, STELLAR_CALM } from '../../stellar/story';
import { noteParams, noteSchedule } from '../../stellar/terms';

export function StellarNoteCard({ row, contract, now }: { row: NoteRow; contract: string; now: number }) {
  const { id, n, cover } = row;
  const p = noteParams(n);
  const s = noteSchedule(n);
  const r = rateOf(p, 'USDC', s);
  const calm = calmOf(n);
  const next = nextOf(n, now);
  const marks = marksOf(n);
  const finished = calm !== 'open' && calm !== 'running' && calm !== 'unwinding';
  const c = coverOf(n, cover);
  const buyable = calm === 'open' && now < Number(n.terms.strike_at);
  const left = Number(n.terms.cap - n.sold);
  const href = `/stellar/note/${id}${contract === CURRENT ? '' : `?contract=${contract}`}`;
  return (
    <Link to={href} className={`nc${finished ? ' finished' : ''}`} data-stellar-note={id} data-status={calm} aria-label={`${plainName(p)}: ${r.big} ${r.sub}`}>
      <div className="nc-top">
        <AssetStack syms={[n.terms.underlying]} size={30} label={false} />
        <div className="nc-title">
          <h3>
            {plainName(p)} <span className="muted small">#{id}</span>
          </h3>
          <div className="nc-tags">
            <span className="tag">{productTag(p)}</span>
            <span className="tag chain">Stellar · USDC</span>
          </div>
        </div>
        {finished ? (
          <span className={`nc-done c-${calm}`}>{STELLAR_CALM[calm]}</span>
        ) : (
          <span className={`nc-live${calm === 'open' ? ' open' : ''}`} data-countdown>
            {next ? (
              <>
                {next.label} in <b className="num">{countdown(next.at, now)}</b>
              </>
            ) : (
              STELLAR_CALM[calm]
            )}
          </span>
        )}
      </div>
      <div className="nc-mid">
        <div className="nc-rate">
          <strong className="num">{r.big}</strong>
          <span>{r.sub}</span>
          {r.cond && r.cond !== 'fixed' && <span className="nc-cond">{r.cond}</span>}
        </div>
        <ul className="nc-facts">
          {factsOf(p, s, [
            <span key="c">
              {num(n.terms.collateral_amount).toLocaleString(undefined, { maximumFractionDigits: 1 })} XLM
              {c?.pct != null ? ` · ${c.pct.toFixed(0)}% cover` : ''}
            </span>,
          ]).map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      </div>
      <BarrierBar
        p={p}
        marks={marks}
        past={finished}
        legend={false}
        note={calm === 'open' ? 'Lines are set against the starting price, fixed when the book closes.' : undefined}
      />
      <div className="nc-foot">
        <span className="nc-feed">
          {calm === 'open'
            ? `${left.toLocaleString()} of ${Number(n.terms.cap).toLocaleString()} units left · ${num(n.terms.unit_price)} USDC a unit`
            : `Reflector checked ${Math.min(n.next + (finished ? 1 : 0), n.terms.observations.length)} of ${n.terms.observations.length}${marks[0] ? ` · ${marks[0].sym} ${marks[0].pct.toFixed(1)}% of start` : ''}`}
        </span>
        <span className={`btn sm${buyable ? ' primary' : ''}`}>
          {buyable ? 'Buy units' : 'See the note'}
          <ArrowRight className="i" />
        </span>
      </div>
    </Link>
  );
}
