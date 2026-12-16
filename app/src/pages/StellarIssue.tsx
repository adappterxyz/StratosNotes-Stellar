/**
 * Issue a note on Stellar testnet: the main issue flow's five steps (Basics → Terms → Schedule → Collateral → Review &
 * issue), its header, step bar, navigation and live preview, set to what the Stellar contract takes (stellar/terms.ts).
 * The step lives in the address (?step=), the terms in this tab's session, so Back walks the steps.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import '../issue.css';
import { IssuePreview } from '../components/issue/Preview';
import { listingOf } from '../lib/listing';
import { WizardHeader } from '../components/issue/WizardHeader';
import { PRODUCTS, STEPS } from '../components/issue/wizard-data';
import { BasicsStep, CollateralStep, ScheduleStep, StellarChip, TermsStep } from '../components/stellar/IssueSteps';
import { ReviewStep } from '../components/stellar/ReviewStep';
import { useUnderlyingPrice, useXlmPrice } from '../stellar/hooks';
import { datesOf, DEFAULT_DRAFT, draftErrors, paramsOf, sizeOf, xlmNeeded, type Draft } from '../stellar/terms';

const KEY = 'sn-stellar-draft';
const loadDraft = (): Draft => {
  try {
    return { ...DEFAULT_DRAFT, ...(JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as Partial<Draft>) };
  } catch {
    return DEFAULT_DRAFT;
  }
};

export default function StellarIssue() {
  const [search, setSearch] = useSearchParams();
  const step = Math.min(4, Math.max(0, Number(search.get('step')) || 0));
  const setStep = (s: number) => setSearch({ step: String(s) });
  const [d, setD] = useState<Draft>(loadDraft);
  const set = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }));
  useEffect(() => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(d));
    } catch {
      /* storage blocked */
    }
  }, [d]);
  const [reached, setReached] = useState(step);
  useEffect(() => setReached((r) => Math.max(r, step)), [step]);
  // Braces: scrollTo returns a Promise in newer Chrome, and an effect must return nothing or a cleanup function.
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [step]);

  const xlmUsd = useXlmPrice();
  const undUsd = useUnderlyingPrice(d.underlying);
  const xlm = d.xlm ?? xlmNeeded(d, xlmUsd);
  const errors = draftErrors(d, xlm, xlmUsd);
  const p = useMemo(() => paramsOf(d), [d]);
  const { strike, checks } = datesOf(d);
  const schedule = { strikeDate: strike, obsDates: checks };
  const demo = d.everyMin < 24 * 60;
  const fmtT = (s: number) =>
    demo
      ? new Date(s * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : new Date(s * 1000).toLocaleDateString([], { dateStyle: 'medium' });
  const canNext =
    step === 0 ? !!d.name.trim() : step === 1 ? !errors.terms.length : step === 2 ? !errors.schedule.length : step === 3 ? !errors.collateral.length : true;

  return (
    <main className="page iw" data-stellar-issue-step={step}>
      <WizardHeader
        title={PRODUCTS.find((x) => x.kind === 'phoenix')!.title}
        step={step}
        setStep={setStep}
        reached={reached}
        back="/stellar"
        backLabel="Notes on Stellar"
        chip={<StellarChip />}
      />
      <div className={`iw-body ${step < 4 ? 'with-side' : ''}`}>
        <section className="card iw-step">
          {step === 0 && <BasicsStep d={d} set={set} />}
          {step === 1 && <TermsStep d={d} set={set} errors={errors.terms} apr={listingOf(p, schedule).yield.apr} />}
          {step === 2 && <ScheduleStep d={d} set={set} fmtT={fmtT} />}
          {step === 3 && <CollateralStep d={d} set={set} xlm={xlm} xlmUsd={xlmUsd} undUsd={undUsd} errors={errors.collateral} />}
          {step === 4 && <ReviewStep d={d} p={p} schedule={schedule} xlm={xlm} undUsd={undUsd} errors={errors.all} fmtT={fmtT} />}

          <div className="iw-nav">
            {step > 0 ? (
              <button className="btn" onClick={() => setStep(step - 1)}>
                <ArrowLeft className="i" />
                Back
              </button>
            ) : (
              <Link className="btn" to="/stellar" data-back-to-issue>
                <ArrowLeft className="i" />
                Back to notes
              </Link>
            )}
            {step < 4 && (
              <button className="btn primary" disabled={!canNext} onClick={() => setStep(step + 1)} data-continue>
                Continue: {STEPS[step + 1]}
                <ArrowRight className="i" />
              </button>
            )}
          </div>
        </section>
        {step < 4 && <IssuePreview p={p} cash="USDC" chainKey="Stellar" schedule={schedule} size={step >= 2 ? sizeOf(d) : undefined} />}
      </div>
    </main>
  );
}
