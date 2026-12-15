/**
 * The five steps of issuing a note on Stellar, in the main issue flow's markup and words (components/issue/*): the
 * same fields, sliders, presets and timeline, set to what the Stellar contract takes. Basics: the underlying and the
 * name, and settlement: cash, or the asset itself where a token on Stellar delivers it; Terms: the coupon and the three lines; Schedule: the unit, the units on offer,
 * when the book closes and how often the price is checked; Collateral: the XLM locked, how it is counted, and the
 * margin call, payment and unwind times.
 */
import { Timer } from 'lucide-react';
import { Asset, AssetIcon } from '../AssetIcon';
import { Presets, Slider } from '../issue/controls';
import { Num } from '../issue/Num';
import { TermErrors } from '../issue/TermErrors';
import { PRODUCTS } from '../issue/wizard-data';
import { fmtMoney, fmtPrice } from '../../lib/format';
import { deliveryLabel, deliveryOf, STELLAR_NAME, UNDERLYINGS } from '../../stellar/config';
import { couponOf, coverPct, datesOf, deliveryPerUnit, sizeOf, underlyingName, xlmNeeded, type Draft } from '../../stellar/terms';

type Set = (patch: Partial<Draft>) => void;
const PHOENIX = PRODUCTS.find((x) => x.kind === 'phoenix')!;

/** "Runs on Stellar testnet · raises USDC", in view on every step (as ChainChip). */
export function StellarChip() {
  return (
    <span className="iw-chip" data-chain-chip="stellar-testnet">
      <AssetIcon sym="USDC" size={16} />
      <span>
        Runs on <b>Stellar</b> · raises <b>USDC</b>
      </span>
    </span>
  );
}

export function BasicsStep({ d, set }: { d: Draft; set: Set }) {
  const pick = (s: string) => {
    const old = `${d.underlying} `;
    set({
      underlying: s,
      ...(d.name.startsWith(old) ? { name: `${s} ${d.name.slice(old.length)}` } : {}),
      ...(deliveryOf(s) ? {} : { settlement: 'cash' as const }),
    });
  };
  const fx = UNDERLYINGS.find((u) => u.symbol === d.underlying)?.oracle === 'fx';
  const tok = deliveryOf(d.underlying);
  return (
    <>
      <h2>
        <span className="iw-ic sm" aria-hidden="true">
          {PHOENIX.icon}
        </span>
        {PHOENIX.title}
        <small className="iw-tech">{PHOENIX.tech} · autocallable</small>
      </h2>
      <p className="small muted m-0">{PHOENIX.line.replace('; missed ones can be paid later.', '.')} It can repay early.</p>
      <div className="field" id="iw-network" data-issue-network="stellar-testnet">
        <span className="lbl">Where it runs</span>
        <strong>{STELLAR_NAME}</strong>
        <span className="hint">
          Notes on Stellar are issued and paid in USDC there. Investors can also buy with USDC on Base or Solana: Circle's
          CCTP carries it, and pays them back there. Collateral: XLM, locked in the note.
        </span>
      </div>
      <div className="field">
        <span className="lbl">What it's on</span>
        <div className="row iw-unds" role="group" aria-label="Underlying" data-stellar-underlyings>
          {UNDERLYINGS.map((u) => (
            <button
              key={u.symbol}
              type="button"
              className={`chip ${d.underlying === u.symbol ? 'on' : ''}`}
              aria-pressed={d.underlying === u.symbol}
              onClick={() => pick(u.symbol)}
              title={`${u.name}: priced by Reflector${u.oracle === 'fx' ? ' (currencies and gold)' : ''}`}
              data-underlying={u.symbol}
            >
              <AssetIcon sym={u.symbol} size={18} />
              {u.symbol}
            </button>
          ))}
        </div>
        <span className="hint" data-underlying-sources>
          {d.underlying}/USD ({underlyingName(d.underlying)}) from Reflector on Stellar
          {fx ? ', its currencies and gold oracle' : ''}. Each check reads the price Reflector recorded for the check's own
          time, so a check run late gives the same result.
        </span>
      </div>
      <div className="field" data-settlement={d.settlement}>
        <span className="lbl">Below the money-back line at the end, holders get</span>
        <div className="seg" role="radiogroup" aria-label="Settlement">
          <button
            type="button"
            role="radio"
            aria-checked={d.settlement === 'cash'}
            className={d.settlement === 'cash' ? 'active' : ''}
            onClick={() => set({ settlement: 'cash' })}
          >
            <Asset sym="USDC" size={16} />
            Cash
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={d.settlement === 'physical'}
            className={d.settlement === 'physical' ? 'active' : ''}
            disabled={!tok && d.settlement !== 'physical'}
            title={tok ? undefined : `${d.underlying} has no token on Stellar to deliver: the note settles in cash.`}
            data-physical-disabled={tok ? undefined : true}
            onClick={() => set({ settlement: 'physical' })}
          >
            <AssetIcon sym={d.underlying} size={16} />
            The asset itself
          </button>
        </div>
        <span className="hint" data-settlement-hint>
          {!tok
            ? `Cash only. ${d.underlying} has no token on Stellar to deliver: the note settles in cash, final ÷ strike in USDC.`
            : d.settlement === 'physical'
              ? `The asset itself: ${deliveryLabel(tok)} on ${STELLAR_NAME}, what the principal bought at the start price (unit price ÷ start price a unit). Holders on Stellar get it in their own account; holders who bought from Base or Solana get it at the Stellar account they named when buying.${tok.kind === 'native' ? '' : ` Each account needs a trustline for ${tok.code} to receive it.`} Coupons, and the principal at or above the line, stay in USDC.`
              : `The cut principal in USDC: final ÷ start of each unit's price. Or the asset itself: ${deliveryLabel(tok)} on ${STELLAR_NAME}.`}
        </span>
      </div>
      <div className="field">
        <label htmlFor="iw-name">Name</label>
        <input id="iw-name" value={d.name} onChange={(e) => set({ name: e.target.value })} />
      </div>
    </>
  );
}

export function TermsStep({ d, set, errors, apr }: { d: Draft; set: Set; errors: string[]; apr: number | null }) {
  const kiWarn =
    d.moneyBackPct > d.couponLinePct
      ? 'The money-back line is above the coupon line: investors would lose money while coupons are still paid.'
      : d.moneyBackPct >= 95
        ? 'Almost no room: any small fall at the end costs investors money.'
        : null;
  return (
    <>
      <h2>Terms</h2>
      <p className="small muted m-0">
        Lines are % of {d.underlying}'s starting price, fixed when the book closes. {d.underlying} is checked on each date.
      </p>
      <div className="sl-grid">
        <Slider
          id="iw-cpn"
          label="Coupon each period"
          tech="coupon"
          value={d.couponPct}
          onChange={(v) => set({ couponPct: v })}
          min={0.25}
          max={10}
          step={0.25}
          suffix="%"
          hint={`Paid in USDC: ${fmtMoney(couponOf(d), 4)} per unit at each check${apr !== null ? `, about ${Math.round(apr * 10) / 10}% a year` : ''}.`}
          warn={apr !== null && apr > 25 ? `About ${Math.round(apr)}% a year is very generous: make sure your collateral covers every coupon.` : null}
        />
        <Slider
          id="iw-cb"
          label="Coupon line"
          tech="coupon barrier"
          value={d.couponLinePct}
          onChange={(v) => set({ couponLinePct: v })}
          min={40}
          max={100}
          suffix="%"
          hint={`A coupon is paid at each check where ${d.underlying} is at or above it.`}
        />
        <Slider
          id="iw-ki"
          label="Money-back line"
          tech="knock-in"
          value={d.moneyBackPct}
          onChange={(v) => set({ moneyBackPct: v })}
          min={30}
          max={100}
          suffix="%"
          safe={{ from: 30, to: 70, label: 'usual' }}
          hint={`Below it at the end, investors get back only what ${d.underlying} is worth (final ÷ start).`}
          warn={kiWarn}
        />
        <Slider
          id="iw-ac"
          label="Early-repayment line"
          tech="autocall"
          value={d.autocallPct}
          onChange={(v) => set({ autocallPct: v })}
          min={80}
          max={130}
          suffix="%"
          hint="At or above it on a check, the note ends early and investors get their USDC back."
          warn={d.autocallPct < d.couponLinePct ? 'The early-repayment line is below the coupon line.' : null}
        />
        <Slider
          id="iw-obs"
          label="Number of checks"
          tech="observations"
          value={d.checks}
          onChange={(v) => set({ checks: v })}
          min={1}
          max={12}
          hint="The price is checked on each date; the last check ends the note."
        />
      </div>
      <TermErrors errors={errors} />
    </>
  );
}

const UNIT = [0.1, 1, 10];
const UNITS = [20, 100, 1000];
const BOOK = [
  { min: 15, label: 'In 15 minutes' },
  { min: 60, label: 'In 1 hour' },
  { min: 24 * 60, label: 'Tomorrow' },
  { min: 7 * 24 * 60, label: 'In a week' },
];
const EVERY = [
  { min: 5, label: 'Demo: every 5 minutes', sub: 'Watch a whole note run', star: true },
  { min: 60, label: 'Every hour', sub: 'A short test' },
  { min: 24 * 60, label: 'Every day', sub: '' },
  { min: 7 * 24 * 60, label: 'Every week', sub: '' },
];

export function ScheduleStep({ d, set, fmtT }: { d: Draft; set: Set; fmtT: (s: number) => string }) {
  const { strike, checks } = datesOf(d);
  const demo = d.everyMin < 60;
  const runs = Math.round(((checks[checks.length - 1] ?? strike) - strike) / 60);
  return (
    <>
      <h2>Schedule</h2>
      <div className="iw-field">
        <div className="iw-field-h">
          <label htmlFor="is-unit">Price of one unit</label>
          <span className="with-suffix maxw-200">
            <input id="is-unit" type="number" min={0} step="any" value={d.unitPrice} onChange={(e) => set({ unitPrice: Number(e.target.value) })} />
            <span className="suffix">USDC</span>
          </span>
        </div>
        <Presets label="Unit price" options={UNIT.map((u) => ({ label: `${u} USDC`, value: u }))} value={d.unitPrice} onPick={(v) => set({ unitPrice: v })} />
        <span className="hint">What investors pay for a unit, and the principal it pays back. Testnet USDC: keep it small.</span>
      </div>

      <div className="iw-field">
        <div className="iw-field-h">
          <label htmlFor="is-size">Units on offer</label>
          <span className="with-suffix maxw-200">
            <input id="is-size" type="number" min={1} step={1} value={d.units} onChange={(e) => set({ units: Math.floor(Number(e.target.value)) })} />
            <span className="suffix">units</span>
          </span>
        </div>
        <Presets label="Units" options={UNITS.map((u) => ({ label: u.toLocaleString(), value: u }))} value={d.units} onPick={(v) => set({ units: v })} />
        <span className="hint">
          Raises up to <b className="num">{fmtMoney(sizeOf(d))} USDC</b>.
        </span>
      </div>

      <div className="iw-field">
        <div className="iw-field-h">
          <label htmlFor="is-strike">Book closes</label>
          <span className="with-suffix maxw-200">
            <input id="is-strike" type="number" min={5} value={d.openMin} onChange={(e) => set({ openMin: Math.max(5, Number(e.target.value) || 5) })} />
            <span className="suffix">minutes</span>
          </span>
        </div>
        <Presets label="Book closes" options={BOOK.map((b) => ({ label: b.label, value: b.min }))} value={d.openMin} onPick={(v) => set({ openMin: v })} />
        <span className="hint">Investors can buy until then; the starting price is fixed at that moment.</span>
      </div>

      <div className="iw-field">
        <div className="iw-field-h">
          <label htmlFor="is-every">How often the price is checked</label>
          <span className="with-suffix maxw-200">
            <input id="is-every" type="number" min={5} step={5} value={d.everyMin} onChange={(e) => set({ everyMin: Math.max(5, Number(e.target.value) || 5) })} />
            <span className="suffix">minutes</span>
          </span>
        </div>
        <Presets
          label="Check every"
          options={EVERY.map((e) => ({ label: e.label, sub: e.sub || undefined, value: e.min, star: e.star }))}
          value={d.everyMin}
          onPick={(v) => set({ everyMin: v })}
        />
      </div>

      <div className="iw-field">
        <div className="iw-field-h">
          <span className="lbl">Which price each check uses</span>
        </div>
        <span className="hint">
          The price Reflector recorded for the check's own time. Reflector records a price every 5 minutes, so the close and
          every check sit on that grid; it keeps about a day of history, after which a check takes the latest price if it is
          under 15 minutes old.
        </span>
      </div>

      <div className="iw-timeline" aria-label="Dates">
        <span className="iw-tl-dot start">
          <b>Start</b>
          {fmtT(strike)}
        </span>
        {checks.map((t, i) => (
          <span key={i} className={`iw-tl-dot${i === checks.length - 1 ? ' end' : ''}`}>
            <b>{i === checks.length - 1 ? 'End' : `Check ${i + 1}`}</b>
            {fmtT(t)}
          </span>
        ))}
      </div>
      <p className="small muted m-0">
        On {STELLAR_NAME}.{' '}
        {demo && (
          <span className="iw-demo">
            <Timer className="i" /> The whole note runs in about {runs} minutes after the book closes: watch it live.
          </span>
        )}
      </p>
    </>
  );
}

const TIMING = [
  { label: 'Fast demo', sub: '30 min to pay, unwind after 1 h without a price', t: { grace: 30, stall: 1 } },
  { label: 'Relaxed demo', sub: '1 h to pay, unwind after 1 day', t: { grace: 60, stall: 24 } },
  { label: 'Standard', sub: '2 days to pay, unwind after 3 days', t: { grace: 2 * 24 * 60, stall: 72 } },
];

export function CollateralStep({
  d,
  set,
  xlm,
  xlmUsd,
  undUsd,
  errors,
}: {
  d: Draft;
  set: Set;
  /** The XLM that will be locked: the issuer's amount, or what covers the book. */
  xlm: number | null;
  xlmUsd: number | null;
  /** The underlying's price now, for the delivery reserve of a physical note. */
  undUsd: number | null;
  errors: string[];
}) {
  const need = xlmNeeded(d, xlmUsd);
  const tok = d.settlement === 'physical' ? deliveryOf(d.underlying) : null;
  const perUnit = deliveryPerUnit(d, undUsd);
  const cover = xlm !== null ? coverPct(d, xlm, xlmUsd) : null;
  return (
    <>
      <h2>Collateral</h2>
      <p className="small muted">
        You lock XLM for the note's whole life. Investors' USDC comes to you; if you miss a payment, holders take the XLM,
        unit for unit.
      </p>
      <div className="field" data-held-on="note">
        <span className="lbl">Where the collateral sits</span>
        <div className="seg iw-seg-wrap" role="radiogroup" aria-label="Collateral held on">
          <button type="button" role="radio" aria-checked className="active">
            {STELLAR_NAME} (the note's chain)
          </button>
        </div>
        <span className="hint">XLM, locked in the note on Stellar. Investors on Base or Solana name a Stellar account for it.</span>
      </div>
      <div className="field">
        <span className="lbl">Assets you lock</span>
        <div className="row iw-unds" role="group" aria-label="Collateral">
          <button type="button" className="chip on" aria-pressed title="XLM: valued by Reflector">
            <AssetIcon sym="XLM" size={18} />
            XLM
          </button>
        </div>
        <span className="hint" data-xlm-price>
          {xlmUsd ? `XLM is at $${fmtPrice(xlmUsd)} on Reflector, read every minute.` : "Reading XLM's price from Reflector…"} The
          note values it all along: anyone can make a margin call when it stops covering the principal.
        </span>
      </div>
      <Slider
        id="iw-ratio"
        label="How much collateral"
        tech="cover at issue, % of the principal"
        value={d.initialPct}
        onChange={(v) => set({ initialPct: v })}
        min={100}
        max={300}
        step={5}
        suffix="%"
        safe={{ from: 120, to: 300, label: 'room for XLM to fall' }}
        hint={`${fmtMoney((sizeOf(d) * d.initialPct) / 100)} USDC of counted value if all ${d.units.toLocaleString()} units sell. You can take back only what is above it.`}
      />
      <Slider
        id="iw-mc"
        label="Margin call below"
        tech="maintenance, % of the principal"
        value={d.maintenancePct}
        onChange={(v) => set({ maintenancePct: v })}
        min={50}
        max={Math.max(100, d.initialPct)}
        step={5}
        suffix="%"
        hint="Under it, anyone can open a margin call; you, or anyone, top up within the time below, or the note defaults."
        warn={d.maintenancePct > d.initialPct ? 'Above the cover at issue: a margin call could open straight away.' : null}
      />
      <div className="iw-field">
        <div className="iw-field-h">
          <label htmlFor="iw-xlm">XLM to lock</label>
          <span className="with-suffix maxw-200">
            <input
              id="iw-xlm"
              type="number"
              min={0}
              step="any"
              value={xlm ?? ''}
              placeholder={need === null ? 'reading the price…' : String(need)}
              onChange={(e) => set({ xlm: e.target.value === '' ? null : Number(e.target.value) })}
            />
            <span className="suffix">XLM</span>
          </span>
        </div>
        <span className="hint" data-xlm-cover>
          {need !== null && cover !== null
            ? `${fmtMoney(xlm ?? 0, 1)} XLM counts for ${cover.toFixed(0)}% of the principal after the haircut.${d.xlm === null ? ' Filled in for you: enough for the cover at issue, with 5% to spare.' : ''}`
            : 'Filled in for you once XLM’s price is read.'}
        </span>
        {d.xlm !== null && need !== null && (
          <button type="button" className="linkish xs" onClick={() => set({ xlm: null })}>
            Use {need} XLM
          </button>
        )}
      </div>
      <div className="iw-field">
        <div className="iw-field-h">
          <span className="lbl">Time to pay investors or cover a margin call, and when a silent oracle ends the note</span>
        </div>
        <Presets
          label="Payment timing"
          options={TIMING.map((o) => ({ label: o.label, sub: o.sub, value: o.t }))}
          value={{ grace: d.graceMin, stall: d.stallHours }}
          onPick={(v) => set({ graceMin: v.grace, stallHours: v.stall })}
        />
        <div className="iw-pair">
          <div className="field">
            <label htmlFor="is-grace">Pay or cover within (minutes)</label>
            <input id="is-grace" type="number" min={1} value={d.graceMin} onChange={(e) => set({ graceMin: Math.max(1, Number(e.target.value) || 1) })} />
          </div>
          <div className="field">
            <label htmlFor="is-stall">Unwind after no price for (hours)</label>
            <input id="is-stall" type="number" min={1} step="any" value={d.stallHours} onChange={(e) => set({ stallHours: Number(e.target.value) })} />
          </div>
        </div>
        <span className="hint">
          You fund each payment after its check, within this time; if you miss it, anyone can declare the default and holders
          share the XLM. A check with no price for the second time lets anyone unwind the note: you owe the principal within
          the time to pay, or it defaults. A start price that never comes cancels the note and refunds every holder.
        </span>
      </div>
      {tok && (
        <div className="field" data-delivery-reserve>
          <span className="lbl">Delivery reserve</span>
          <strong>
            {perUnit === null
              ? `Reading ${d.underlying}'s price…`
              : `About ${fmtMoney(perUnit * d.units, 6)} ${tok.code} if all ${d.units.toLocaleString()} units sell`}
          </strong>
          <span className="hint">
            {deliveryLabel(tok)}, deposited into the note before it ends: what delivery takes below the money-back line,
            unit price ÷ start price a unit ({perUnit === null ? '…' : `${fmtMoney(perUnit, 6)} ${tok.code}`} at today's{' '}
            {d.underlying} price; the start price fixes it). The final payment counts as made only with the USDC due and
            the tokens due; what is left of the reserve comes back to you when the note ends, and goes to the holders if
            it defaults. Holders on Stellar get the tokens in their own account, holders from Base or Solana at the
            Stellar account they named.
          </span>
        </div>
      )}
      <details className="adv">
        <summary>More options: the haircut</summary>
        <div className="adv-body form-grid">
          <Num
            id="iw-hc"
            label="XLM counted at (haircut, % of its price)"
            suffix="%"
            value={d.haircutPct}
            onChange={(v) => set({ haircutPct: v })}
            hint="What one XLM counts for against the principal: a cushion for its price moving between checks."
          />
        </div>
      </details>
      <TermErrors errors={errors} />
    </>
  );
}
