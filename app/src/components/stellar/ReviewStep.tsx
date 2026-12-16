/**
 * Step 5, Review & issue, as the main flow's (components/issue/ReviewStep.tsx): what investors see (their card, what
 * they get and the main risk), what the issuer commits to, the note played through, then the issue panel: connect
 * Varial and sign the contract's `issue`.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import type { ProductParams } from '@sn/core';
import type { Schedule } from '../../lib/listing';
import { getLine, riskLine } from '../../lib/story';
import { fmtMoney } from '../../lib/format';
import { PlayNote } from '../PlayNote';
import { Steps, type StepState } from '../ui';
import { IssuePreview } from '../issue/Preview';
import { CURRENT, deliveryLabel, deliveryOf, EXPLORER, explain, XLM } from '../../stellar/config';
import { issueNote, read, tokenBalance } from '../../stellar/contract';
import { contractTerms, couponOf, deliveryPerUnit, sizeOf, type Draft } from '../../stellar/terms';
import { useStellarWallet } from '../../stellar/wallet';
import { StellarWalletRow } from './Wallets';

const dur = (min: number) =>
  min >= 24 * 60 && min % (24 * 60) === 0
    ? `${min / (24 * 60)} day${min === 24 * 60 ? '' : 's'}`
    : min >= 60 && min % 60 === 0
      ? `${min / 60} hour${min === 60 ? '' : 's'}`
      : `${min} minutes`;

export function ReviewStep({
  d,
  p,
  schedule,
  xlm,
  undUsd,
  errors,
  fmtT,
}: {
  d: Draft;
  p: ProductParams;
  schedule: Schedule;
  xlm: number | null;
  undUsd: number | null;
  errors: string[];
  fmtT: (s: number) => string;
}) {
  const tok = d.settlement === 'physical' ? deliveryOf(d.underlying) : null;
  const perUnit = deliveryPerUnit(d, undUsd);
  const wallet = useStellarWallet();
  const [state, setState] = useState<{ sign: StepState; done?: { id: number; hash: string; strike: number } }>({
    sign: 'todo',
  });
  const [err, setErr] = useState('');
  const issue = async () => {
    if (!wallet.address || xlm === null) return;
    setErr('');
    setState({ sign: 'now' });
    try {
      const { terms, strike } = contractTerms(d, wallet.address, xlm);
      // Locking the XLM: an account short of it is refused by XLM's token contract with its own #10, which reads
      // like the notes contract's "stale price", so check first and say so.
      const have = await tokenBalance(XLM, wallet.address);
      if (have < terms.collateral_amount + 20_000_000n)
        throw new Error(
          `The collateral is ${fmtMoney(Number(terms.collateral_amount) / 1e7, 2)} XLM and your account holds ${fmtMoney(Number(have) / 1e7, 2)} (it also keeps about 2 XLM for itself and its fees). Add XLM, or lower the size.`,
        );
      const hash = await issueNote(CURRENT, terms);
      const id = await read<number>(CURRENT, 'count');
      setState({ sign: 'done', done: { id, hash, strike } });
    } catch (e) {
      setState({ sign: 'err' });
      setErr(explain(e));
    }
  };
  const done = state.done;
  return (
    <>
      <h2>Review & issue</h2>
      <div className="iw-rev">
        <section className="iw-rev-col" aria-labelledby="rev-see">
          <h3 id="rev-see">What investors see</h3>
          <IssuePreview p={p} cash="USDC" chainKey="Stellar" schedule={schedule} size={sizeOf(d)} />
          <ul className="iw-says">
            <li className="good">{getLine(p, 'USDC')}</li>
            <li className="risk">{riskLine(p, 'USDC')}</li>
          </ul>
          <p className="xs muted m-0">
            Investors can pay with USDC on Stellar, Base or Solana; Circle's CCTP carries it, and pays them back on their
            own chain.
            {tok
              ? ` Below the money-back line they get ${tok.code} instead, on Stellar: in their own account, or for buyers from Base or Solana at the Stellar account they named.`
              : ''}
          </p>
        </section>
        <section className="iw-rev-col" aria-labelledby="rev-commit">
          <h3 id="rev-commit">What you commit to</h3>
          <ul className="iw-commit">
            <li>
              <b>
                Raise up to {fmtMoney(sizeOf(d))} USDC: {d.units.toLocaleString()} units at {d.unitPrice} USDC.
              </b>{' '}
              The book is open until {fmtT(Number(schedule.strikeDate))}; the price is checked {d.checks} time
              {d.checks === 1 ? '' : 's'}, every {dur(d.everyMin)}.
            </li>
            <li>
              <b>
                Lock {xlm === null ? '—' : fmtMoney(xlm, 1)} XLM, counted at {d.haircutPct}% of its price: at least{' '}
                {d.initialPct}% of the principal
              </b>
              , until the last payment. You can take back only what is above that level.
            </li>
            <li>
              <b>Pay {fmtMoney(couponOf(d), 4)} USDC per unit at each check at or above the coupon line,</b> and the
              principal when the note ends, within {dur(d.graceMin)} of the check.
            </li>
            {tok && (
              <li data-commit-delivery>
                <b>
                  Below the {d.moneyBackPct}% money-back line at the end, deliver {deliveryLabel(tok)} instead of the
                  principal: unit price ÷ start price a unit
                  {perUnit === null ? '' : ` (about ${fmtMoney(perUnit * d.units, 6)} ${tok.code} for all ${d.units.toLocaleString()} units at today's price)`}.
                </b>{' '}
                Deposit it into the note's reserve before the end; the final payment counts as made only with the tokens.
                Holders on Stellar get them in their account, holders from Base or Solana at the Stellar account they named.
              </li>
            )}
            <li>
              <b>Keep the cover above {d.maintenancePct}%.</b> Below it anyone can make a margin call; top up within{' '}
              {dur(d.graceMin)}, or the note defaults and holders share the XLM, unit for unit.
            </li>
            <li>
              Nobody runs the note: fixing the start price, the checks and a default are open to anyone. The contract has no
              owner and cannot be paused. If the oracle stops for {d.stallHours} hours, anyone can unwind it.
            </li>
          </ul>
        </section>
      </div>

      <PlayNote p={p} cash="USDC" schedule={schedule} title="Try it before you issue" />

      <section className="card stack gap-12" data-stellar-issue>
        <div className="spread">
          <h3>Issue on Stellar testnet</h3>
          <span className="xs muted">From your Stellar account, which becomes the issuer</span>
        </div>
        <StellarWalletRow forIssuer hint="Varial, set to Testnet. It pays the network fee and locks the XLM." />
        {errors.length > 0 && (
          <ul className="issues">
            {errors.map((e) => (
              <li key={e} className="err">
                {e}
              </li>
            ))}
          </ul>
        )}
        {!done && (
          <button
            className="btn primary lg"
            disabled={!wallet.address || errors.length > 0 || state.sign === 'now'}
            onClick={issue}
            data-issue-stellar
          >
            {state.sign === 'now'
              ? 'Confirm in Varial…'
              : wallet.address
                ? `Issue and lock ${xlm === null ? '' : `${fmtMoney(xlm, 1)} `}XLM`
                : 'Connect Varial to issue'}
          </button>
        )}
        {state.sign !== 'todo' && (
          <Steps
            items={[
              { label: 'Sign the note’s terms; the XLM is locked in the same transaction', state: state.sign },
              { label: 'Open to investors on Stellar, Base and Solana', state: done ? 'done' : 'todo' },
            ]}
          />
        )}
        {err && (
          <div className="notice err" role="alert">
            {err}
          </div>
        )}
        {done && (
          <div className="notice ok" role="status" data-issued={done.id}>
            Issued: note {done.id}, the book is open until {fmtT(done.strike)}.{' '}
            <Link to={`/stellar/note/${done.id}`}>Open the note</Link> ·{' '}
            <a href={`${EXPLORER}/tx/${done.hash}`} target="_blank" rel="noreferrer">
              View transaction <ExternalLink className="i ic-11" />
            </a>
          </div>
        )}
      </section>
    </>
  );
}
