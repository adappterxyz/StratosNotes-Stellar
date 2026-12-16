/**
 * One note on Stellar, in the note page's layout (pages/Offering.tsx): the summary (what you get, the main risk, the
 * barrier bar, the facts), then beside it buying (with USDC on Stellar, Base or Solana), your position on each chain
 * with its claims, the collateral and its margin call, the payment schedule, and what anyone may do next (fix the start
 * price, run a check, fund a payment, unwind, declare a default). Everything is read live from the contract.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, CheckCircle2, ExternalLink, Radio } from 'lucide-react';
import { createPublicClient, erc20Abi, http } from 'viem';
import { baseSepolia } from 'viem/chains';
import { useAccount, useConfig, useSwitchChain } from 'wagmi';
import { getWalletClient } from 'wagmi/actions';
import '../stellar/stellar.css';
import { AssetStack } from '../components/AssetIcon';
import { BarrierBar } from '../components/BarrierBar';
import { factsOf, rateOf } from '../components/NoteCard';
import { PlayNote } from '../components/PlayNote';
import { When } from '../components/ui';
import { BaseWalletRow, StellarWalletRow } from '../components/stellar/Wallets';
import { SolanaWalletRow } from '../components/crosschain/SolanaWalletRow';
import { useSolanaWallet } from '../components/crosschain/solanaWallet';
import { fmtMoney, fmtPrice } from '../lib/format';
import { useNow } from '../lib/live';
import { countdown, getLine, plainName, productTag, riskLine } from '../lib/story';
import {
  attestationOf,
  buyFromSolana,
  bytesOfHex,
  evmBytes32,
  forwarder32,
  hookFor,
  messengerAbi,
  payoutAccountOf,
  pendingStore,
  receiveOnSolana,
  solanaBytes,
  transmitterAbi,
  waitAttested,
} from '../stellar/cctp';
import { BASE, contractFrom, contractLabel, deliveryByContract, deliveryLabel, CURRENT, EXPLORER, explain, FX_ORACLE, SOL, STELLAR_DOMAIN, takesSolana } from '../stellar/config';
import { a, addTrustline, hasTrustline, num, price, read, readDeliveryNeed, statusOf, tokenBalance, write, type Holder } from '../stellar/contract';
import { useMine, usePending, useStellarNote } from '../stellar/hooks';
import { calmOf, coverOf, marksOf, nextOf, STELLAR_CALM } from '../stellar/story';
import { deliveryOfNote, noteParams, noteSchedule } from '../stellar/terms';

/** A Stellar account, shortened: G…ABCD. */
const shortAcct = (a: string | null | undefined) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : 'the Stellar account named');
import { useStellarWallet } from '../stellar/wallet';

type Msg = { kind: 'ok' | 'err' | 'info'; text: string; href?: string };
type Source = 'stellar' | 'base' | 'sol';
const baseClient = createPublicClient({ chain: baseSepolia, transport: http(BASE.rpc) });

export default function StellarNote() {
  const { id: idParam } = useParams();
  const [search] = useSearchParams();
  const contract = contractFrom(search.get('contract'));
  const id = Number(idParam);
  const now = useNow(1000);
  const { row, error, reload } = useStellarNote(contract, id);
  const [oracleTs, setOracleTs] = useState<number | null>(null);
  const oracleId = row?.n.terms.oracle;
  const dueAt = row ? (statusOf(row.n) === 'open' ? Number(row.n.terms.strike_at) : Number(row.n.terms.observations[row.n.next] ?? 0)) : 0;
  const checkDue = !!row && !!oracleId && dueAt > 0 && now >= dueAt;
  useEffect(() => {
    if (!checkDue || !oracleId) return;
    let live = true;
    const pull = () =>
      read<bigint | number | null>(oracleId, 'last_timestamp')
        .then((v) => live && setOracleTs(v == null ? null : Number(v)))
        .catch(() => {});
    pull();
    const timer = setInterval(pull, 30_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [checkDue, oracleId]);
  const st = useStellarWallet();
  const evm = useAccount();
  const sol = useSolanaWallet();
  const wagmiConfig = useConfig();
  const { switchChainAsync } = useSwitchChain();
  /** The connected EVM wallet, switched to Base Sepolia first: a client for Base exists only once the wallet is on it. */
  const baseWallet = async (why: string) => {
    if (!evm.address) throw new Error(why);
    await switchChainAsync({ chainId: BASE.chainId });
    return getWalletClient(wagmiConfig, { chainId: BASE.chainId });
  };
  const pending = usePending().filter((p) => p.contract === contract && p.note === id);
  const [bump, setBump] = useState(0);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [busy, setBusy] = useState('');
  const [units, setUnits] = useState('1');
  const [source, setSource] = useState<Source>('stellar');
  const [xlmAmt, setXlmAmt] = useState('10');
  const [reserveAmt, setReserveAmt] = useState('');
  const [need, setNeed] = useState<readonly [bigint, bigint] | null>(null);
  const [trusts, setTrusts] = useState<boolean | null>(null);
  const [solBytes, setSolBytes] = useState<Uint8Array | null>(null);
  const [solPayout, setSolPayout] = useState('');
  const solOk = takesSolana(contract);
  useEffect(() => {
    let live = true;
    if (!sol.address) return setSolBytes(null);
    void solanaBytes(sol.address).then((b) => live && setSolBytes(b));
    void payoutAccountOf(sol.address).then((p) => live && setSolPayout(p.toBase58()));
    return () => {
      live = false;
    };
  }, [sol.address]);

  const holders = useMemo(
    () => ({
      stellar: st.address ? ({ kind: 'stellar', address: st.address } as Holder) : null,
      base: evm.address ? ({ kind: 'remote', domain: BASE.domain, bytes: evmBytes32(evm.address) } as Holder) : null,
      sol: solBytes && solOk ? ({ kind: 'remote', domain: SOL.domain, bytes: solBytes } as Holder) : null,
    }),
    [st.address, evm.address, solBytes, solOk],
  );
  // Physical settlement (v5): the token delivered below the money-back line, what delivery would take, and whether
  // the connected Stellar account can hold the token.
  const deliveryAddr = row?.n.terms.delivery ?? null;
  const strikeSet = (row?.n.strike ?? 0n) > 0n;
  useEffect(() => {
    let live = true;
    if (!deliveryAddr || !strikeSet) return setNeed(null);
    void readDeliveryNeed(contract, id).then((v) => live && setNeed(v), () => live && setNeed(null));
    return () => {
      live = false;
    };
  }, [contract, id, deliveryAddr, strikeSet, bump]);
  const deliveryAsset = deliveryAddr ? (deliveryByContract(deliveryAddr)?.asset ?? '') : '';
  useEffect(() => {
    let live = true;
    if (!deliveryAsset || !st.address) return setTrusts(null);
    void hasTrustline(deliveryAsset, st.address).then((v) => live && setTrusts(v));
    return () => {
      live = false;
    };
  }, [deliveryAsset, st.address, bump]);
  const mineSt = useMine(contract, id, holders.stellar, bump);
  const mineBase = useMine(contract, id, holders.base, bump);
  const mineSol = useMine(contract, id, holders.sol, bump);

  if (!Number.isInteger(id) || id < 1) return <Missing text="No such note." />;
  if (!row) return error ? <Missing text={`Could not read note ${id}: ${explain(error)}`} /> : <Loading />;

  const { n, cover } = row;
  const t = n.terms;
  const p = noteParams(n);
  const sched = noteSchedule(n);
  const rate = rateOf(p, 'USDC', sched);
  const calm = calmOf(n);
  const status = statusOf(n);
  const next = nextOf(n, now);
  const marks = marksOf(n);
  const finished = calm !== 'open' && calm !== 'running' && calm !== 'unwinding';
  const c = coverOf(n, cover);
  const unit = num(t.unit_price);
  const tok = deliveryOfNote(t);
  const reserve = n.reserve ?? 0n;
  const deliverDue = (n.deliver_due ?? 0n) * n.sold;
  const left = Number(t.cap - n.sold);
  const open = status === 'open' && now < Number(t.strike_at);
  const isIssuer = !!st.address && st.address === t.issuer;
  const nUnits = Math.floor(Number(units));
  const usdc7 = BigInt(Math.max(0, nUnits)) * t.unit_price;
  const usdc6 = usdc7 / 10n;

  /**
   * A write that moves the signer's own tokens. A token contract refuses with its own numbers, which clash with the
   * notes contract's (#10 is "balance too low" there, "oracle price stale" here; #13 is "no trustline"), so say it in
   * the token's terms.
   */
  const spends = async (p: Promise<string>, what: string) => {
    try {
      return await p;
    } catch (e) {
      const code = /Error\(Contract, #(\d+)\)/.exec(String((e as { message?: string })?.message ?? e))?.[1];
      if (code === '10') throw new Error(`Your Stellar account does not hold enough ${what} for this.`);
      if (code === '13') throw new Error(`Your Stellar account has no trustline for ${what} yet.`);
      throw e;
    }
  };

  /** Run one action: says what is going on, then what happened, and re-reads the note. */
  const act = async (key: string, busyText: string, f: () => Promise<Msg>) => {
    setBusy(key);
    setMsg({ kind: 'info', text: busyText });
    try {
      setMsg(await f());
      reload();
      setBump((x) => x + 1);
    } catch (e) {
      setMsg({ kind: 'err', text: explain(e) });
    } finally {
      setBusy('');
    }
  };

  // ---- buying --------------------------------------------------------------------------------------------------
  const buy = () => {
    if (source === 'stellar')
      return act('buy', 'Confirm in Varial…', async () => {
        const have = await tokenBalance(t.cash, st.address!);
        if (have < usdc7)
          throw new Error(
            `This costs ${fmtMoney(num(usdc7), 2)} USDC and your Stellar account holds ${fmtMoney(num(have), 2)}. Get test USDC at faucet.circle.com (network: Stellar testnet), then try again.`,
          );
        const hash = await spends(write(contract, 'subscribe', a.u32(id), a.addr(st.address!), a.u64(nUnits)), 'USDC');
        return { kind: 'ok', text: `Bought ${nUnits} unit${nUnits === 1 ? '' : 's'}.`, href: `${EXPLORER}/tx/${hash}` };
      });
    if (source === 'base')
      return act('buy', 'Confirm in your Base wallet…', async () => {
        const walletClient = await baseWallet('Connect a wallet for Base Sepolia.');
        const allowance = await baseClient.readContract({
          address: BASE.usdc,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [evm.address!, BASE.messenger],
        });
        if (allowance < usdc6) {
          const h = await walletClient.writeContract({
            account: evm.address,
            chain: baseSepolia,
            address: BASE.usdc,
            abi: erc20Abi,
            functionName: 'approve',
            args: [BASE.messenger, usdc6],
          });
          await baseClient.waitForTransactionReceipt({ hash: h });
        }
        const fwd = forwarder32();
        const tx = await walletClient.writeContract({
          account: evm.address,
          chain: baseSepolia,
          address: BASE.messenger,
          abi: messengerAbi,
          functionName: 'depositForBurnWithHook',
          args: [usdc6, STELLAR_DOMAIN, fwd, BASE.usdc, fwd, 0n, 2000, hookFor(contract, id, st.address!)],
        });
        await baseClient.waitForTransactionReceipt({ hash: tx });
        pendingStore.add({ contract, note: id, tx, chain: 'base', ready: false });
        return {
          kind: 'ok',
          text: 'Burned on Base. Circle attests it in about 20 minutes; then deliver it to Stellar below.',
          href: `${BASE.explorer}/tx/${tx}`,
        };
      });
    return act('buy', 'Confirm in your Solana wallet…', async () => {
      if (!sol.provider || !sol.address) throw new Error('Connect a Solana wallet.');
      const r = await buyFromSolana(sol.provider, sol.address, contract, id, st.address!, usdc6);
      pendingStore.add({ contract, note: id, tx: r.tx, chain: 'sol', ready: false });
      return {
        kind: 'ok',
        text: `Burned on Solana, naming ${r.payout.slice(0, 6)}…${r.payout.slice(-4)} for payouts. Circle attests it in under a minute; then deliver it to Stellar below.`,
        href: SOL.explorer('tx', r.tx),
      };
    });
  };
  const deliver = (tx: string, chain: 'base' | 'sol') =>
    act(`deliver:${tx}`, 'Confirm in Varial…', async () => {
      const m = await attestationOf(chain === 'sol' ? SOL.domain : BASE.domain, tx);
      if (!m) throw new Error("Circle has not attested it yet: try again in a minute.");
      const hash = await write(contract, 'subscribe_cctp', a.bytes(bytesOfHex(m.message)), a.bytes(bytesOfHex(m.attestation)));
      pendingStore.remove(tx);
      return { kind: 'ok', text: `Delivered: the units are recorded for the ${chain === 'sol' ? 'Solana' : 'Base'} address.`, href: `${EXPLORER}/tx/${hash}` };
    });

  // ---- claims --------------------------------------------------------------------------------------------------
  const claimStellar = () =>
    act('claim:stellar', 'Confirm in Varial…', async () => {
      const hash = await write(contract, 'claim', a.u32(id), a.addr(st.address!));
      return { kind: 'ok', text: 'Claimed to your Stellar account.', href: `${EXPLORER}/tx/${hash}` };
    });
  const claimBase = () =>
    act('claim:base', 'Confirm in Varial…', async () => {
      const hash = await write(contract, 'claim_remote', a.u32(id), a.u32(BASE.domain), a.bytes(evmBytes32(evm.address!)));
      if ((mineBase?.cash ?? 0n) < 10n)
        return { kind: 'ok', text: `Sent to ${shortAcct(mineBase?.collateralTo)} on Stellar.`, href: `${EXPLORER}/tx/${hash}` };
      setMsg({ kind: 'info', text: "Burned on Stellar. Waiting for Circle's attestation: keep this page open…" });
      const m = await waitAttested(hash);
      if (!m) return { kind: 'info', text: 'Burned on Stellar. Circle has not attested it yet; anyone can mint it on Base later.', href: `${EXPLORER}/tx/${hash}` };
      const walletClient = await baseWallet('Connect a wallet for Base Sepolia to mint it.');
      const tx = await walletClient.writeContract({
        account: evm.address!,
        chain: baseSepolia,
        address: BASE.transmitter,
        abi: transmitterAbi,
        functionName: 'receiveMessage',
        args: [m.message, m.attestation],
      });
      await baseClient.waitForTransactionReceipt({ hash: tx });
      return { kind: 'ok', text: 'Paid: the USDC is in your Base wallet.', href: `${BASE.explorer}/tx/${tx}` };
    });
  const claimSol = () =>
    act('claim:sol', 'Confirm in Varial…', async () => {
      const hash = await write(contract, 'claim_remote', a.u32(id), a.u32(SOL.domain), a.bytes(solBytes!));
      if ((mineSol?.cash ?? 0n) < 10n)
        return { kind: 'ok', text: `Sent to ${shortAcct(mineSol?.collateralTo)} on Stellar.`, href: `${EXPLORER}/tx/${hash}` };
      setMsg({ kind: 'info', text: "Burned on Stellar. Waiting for Circle's attestation: keep this page open…" });
      const m = await waitAttested(hash);
      if (!m) return { kind: 'info', text: 'Burned on Stellar. Circle has not attested it yet; anyone can mint it on Solana later.', href: `${EXPLORER}/tx/${hash}` };
      setMsg({ kind: 'info', text: 'Attested. Confirm in your Solana wallet…' });
      const r = await receiveOnSolana(sol.provider!, sol.address!, m);
      return { kind: 'ok', text: `Paid: the USDC is in ${r.to.slice(0, 6)}…${r.to.slice(-4)} on Solana.`, href: SOL.explorer('tx', r.tx) };
    });

  // ---- what anyone may do now ----------------------------------------------------------------------------------
  const waitsFor = status === 'open' ? Number(t.strike_at) : status === 'live' && !n.pending ? Number(t.observations[n.next]) : null;
  // The oracle publishes every 5 minutes: a check is due at its time, but its price exists only once the oracle has
  // published at or after it. Until then the contract refuses (error 10), so the button waits for the oracle.
  const priced = waitsFor !== null && oracleTs !== null && oracleTs >= waitsFor;
  const canFix = status === 'open' && now >= Number(t.strike_at) && priced;
  const canObserve = status === 'live' && !n.pending && now >= Number(t.observations[n.next]) && priced;
  const awaitingOracle = waitsFor !== null && now >= waitsFor && !priced;
  const owing = (status === 'live' || status === 'unwinding') && n.pending;
  const canDefault = (owing && now > Number(n.due_by)) || (status === 'live' && n.call_by > 0n && now > Number(n.call_by));
  const canCall = status === 'live' && !!c && ((c.short && !(n.call_by > 0n)) || (!c.short && n.call_by > 0n));
  const canUnwind = waitsFor !== null && n.sold > 0n && now >= waitsFor + Number(t.stall_after);
  const owed = n.due_per_unit * n.sold;
  const fromIssuer = owed > n.proceeds ? owed - n.proceeds : 0n;
  const tokensFromPayer = deliverDue > reserve ? deliverDue - reserve : 0n;
  const anyone: Array<{ key: string; label: string; f: () => void }> = [
    ...(canFix ? [{ key: 'fix_strike', label: 'Fix the start price', f: () => void runFn('fix_strike', 'Start price fixed') }] : []),
    ...(canObserve ? [{ key: 'observe', label: `Run check ${n.next + 1}`, f: () => void runFn('observe', `Check ${n.next + 1} run`) }] : []),
    ...(owing
      ? [
          {
            key: 'fund',
            label: `Fund the payment (${fmtMoney(num(fromIssuer), 4)} USDC${tokensFromPayer > 0n && tok ? ` + ${fmtMoney(num(tokensFromPayer), 7)} ${tok.code}` : ''})`,
            f: () =>
              void act('fund', 'Confirm in Varial…', async () => {
                const hash = await spends(write(contract, 'fund', a.u32(id), a.addr(st.address!)), tok ? `USDC or ${tok.code}` : 'USDC');
                return { kind: 'ok', text: 'Payment funded: holders can claim it.', href: `${EXPLORER}/tx/${hash}` };
              }),
          },
        ]
      : []),
    ...(canCall ? [{ key: 'margin_call', label: c?.short ? 'Make the margin call' : 'End the margin call', f: () => void runFn('margin_call', c?.short ? 'Margin call made' : 'Margin call ended') }] : []),
    ...(canUnwind
      ? [{ key: 'unwind', label: status === 'open' ? 'No start price: cancel and refund' : `No price for check ${n.next + 1}: unwind`, f: () => void runFn('unwind', status === 'open' ? 'Cancelled: every holder can claim a refund' : 'Unwinding: the issuer owes the principal') }]
      : []),
    ...(canDefault ? [{ key: 'default', label: 'Declare the default', f: () => void runFn('default', 'Default declared: holders share the XLM') }] : []),
  ];
  function runFn(fn: string, done: string) {
    return act(fn, 'Confirm in Varial…', async () => {
      const hash = await write(contract, fn, a.u32(id));
      return { kind: 'ok', text: `${done}.`, href: `${EXPLORER}/tx/${hash}` };
    });
  }
  const xlmStroops = BigInt(Math.round((Number(xlmAmt) || 0) * 1e7));
  const topUp = () =>
    act('top_up', 'Confirm in Varial…', async () => {
      const hash = await spends(write(contract, 'top_up', a.u32(id), a.addr(st.address!), a.i128(xlmStroops)), 'XLM');
      return { kind: 'ok', text: `Added ${xlmAmt} XLM of collateral.`, href: `${EXPLORER}/tx/${hash}` };
    });
  const takeBack = () =>
    act('withdraw_collateral', 'Confirm in Varial…', async () => {
      const hash = await write(contract, 'withdraw_collateral', a.u32(id), a.i128(xlmStroops));
      return { kind: 'ok', text: `Took back ${xlmAmt} XLM.`, href: `${EXPLORER}/tx/${hash}` };
    });
  const reserveStroops = BigInt(Math.round((Number(reserveAmt) || 0) * 1e7));
  const depositReserve = () =>
    act('deposit_reserve', 'Confirm in Varial…', async () => {
      const hash = await spends(write(contract, 'deposit_reserve', a.u32(id), a.addr(st.address!), a.i128(reserveStroops)), tok?.code ?? 'the delivery token');
      return { kind: 'ok', text: `Added ${reserveAmt} ${tok?.code ?? ''} to the delivery reserve.`, href: `${EXPLORER}/tx/${hash}` };
    });
  const trust = () =>
    act('trust', 'Confirm in Varial…', async () => {
      const hash = await addTrustline(deliveryAsset);
      return { kind: 'ok', text: `Your account can now hold ${tok?.code}.`, href: `${EXPLORER}/tx/${hash}` };
    });
  const takeProceeds = () =>
    act('take_proceeds', 'Confirm in Varial…', async () => {
      const hash = await write(contract, 'take_proceeds', a.u32(id));
      return { kind: 'ok', text: 'Proceeds sent to your Stellar account.', href: `${EXPLORER}/tx/${hash}` };
    });

  const position = (label: string, m: typeof mineSt, claim: () => void, key: string, where: string, min = 1n) =>
    m && (m.units > 0n || m.cash > 0n || m.collateral > 0n || m.delivered > 0n) ? (
      <div className="stack gap-6" data-position={key}>
        <span className="label">{label}</span>
        <div className="kv">
          <div>
            <span className="label">Units</span>
            <span className="v" data-units>
              {m.units.toString()}
            </span>
          </div>
          <div>
            <span className="label">Claimable</span>
            <span className="v" data-cash>
              {fmtMoney(num(m.cash), 4)} USDC{m.collateral > 0n ? ` + ${fmtMoney(num(m.collateral), 2)} XLM` : ''}
              {m.delivered > 0n && tok ? ` + ${fmtMoney(num(m.delivered), 7)} ${tok.code}` : ''}
            </span>
          </div>
        </div>
        {tok && key !== 'stellar' && (
          <span className="xs muted" data-delivered-to={key}>
            {tok.code} delivered below the money-back line, and XLM after a default, go to {shortAcct(m.collateralTo)} on
            Stellar, the account named when buying{tok.kind === 'native' ? '' : `; it needs a trustline for ${tok.code}`}.
          </span>
        )}
        {tok && key === 'stellar' && tok.kind !== 'native' && trusts === false && (
          <div className="notice warn" data-trustline>
            Your account has no trustline for {tok.code} yet: add it to receive the token if the note ends below the
            money-back line (a claim with tokens fails without it).{' '}
            <button className="btn sm" disabled={!!busy} onClick={() => void trust()} data-add-trustline>
              Add {tok.code} to my account
            </button>
          </div>
        )}
        <button
          className="btn primary"
          disabled={!!busy || !st.address || !(m.cash >= min || m.collateral > 0n || m.delivered > 0n)}
          onClick={claim}
          data-claim={key}
        >
          {busy === `claim:${key}` ? 'Working…' : `Claim to ${where}`}
        </button>
      </div>
    ) : null;

  return (
    <main className="page note-page" data-stellar-note-page={id}>
      <Link to={`/stellar${contract === CURRENT ? '' : `?contract=${contract}`}`} className="small row gap-4">
        <ArrowLeft className="i" />
        Notes on Stellar
      </Link>

      <section className="note-sum" aria-label="In short">
        <div className="card ns-main">
          <div className="ns-tags">
            <AssetStack syms={[t.underlying]} size={28} label={false} />
            <span className="tag">{productTag(p)}</span>
            <span className="tag chain">Stellar · USDC</span>
            {contract !== CURRENT && <span className="tag">Earlier contract ({contractLabel(contract)})</span>}
          </div>
          <div className="ns-title">
            <h1>
              {plainName(p)} <span className="muted">#{id}</span>
            </h1>
          </div>
          <div className="ns-status" data-phase={status}>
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
            <span className="xs muted row gap-4">
              <Radio className="i ic-12 text-success" />
              Live · read from the contract on Stellar
            </span>
          </div>
          <div className="ns-rate">
            <strong className="num">{rate.big}</strong>
            <span>
              {rate.sub}
              {rate.cond && rate.cond !== 'fixed' ? `, ${rate.cond}` : ''}
            </span>
          </div>
          <div className="ns-say">
            <p className="good">
              <CheckCircle2 className="i" />
              <span>
                <b>What you get.</b> {getLine(p, 'USDC')}
              </span>
            </p>
            <p className="risk">
              <AlertTriangle className="i" />
              <span>
                <b>The main risk.</b> {riskLine(p, 'USDC')}
              </span>
            </p>
          </div>
          <BarrierBar
            p={p}
            marks={marks}
            past={finished}
            note={calm === 'open' ? 'The lines are set against the starting price, which Reflector fixes when the book closes.' : undefined}
          />
          <ul className="nc-facts">
            {factsOf(p, sched, [<span key="p">Claim payouts any time, on your own chain</span>]).map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
          <dl className="ns-kv">
            <div>
              <dt>Unit</dt>
              <dd className="num">{unit} USDC</dd>
            </div>
            <div>
              <dt>Sold</dt>
              <dd className="num" data-sold>
                {n.sold.toString()} of {t.cap.toString()}
              </dd>
            </div>
            <div>
              <dt>{t.underlying} start price</dt>
              <dd className="num">{n.strike > 0n ? `$${fmtPrice(price(n.strike))}` : <When t={Number(t.strike_at)} />}</dd>
            </div>
            <div>
              <dt>Paid so far per unit</dt>
              <dd className="num">{fmtMoney(num(n.paid_per_unit), 4)} USDC</dd>
            </div>
            <div>
              <dt>Prices from</dt>
              <dd>{t.oracle === FX_ORACLE ? 'Reflector FX' : 'Reflector'}</dd>
            </div>
            <div>
              <dt>Issuer</dt>
              <dd>
                <a href={`${EXPLORER}/account/${t.issuer}`} target="_blank" rel="noreferrer" className="num">
                  {t.issuer.slice(0, 6)}…{t.issuer.slice(-4)}
                </a>
              </dd>
            </div>
          </dl>
        </div>

        <aside className="stack ns-side">
          {open && (
            <section className="card buy" data-subscribe>
              <div className="spread">
                <h2>Buy units</h2>
                <span className="xs muted">
                  Open until <When t={Number(t.strike_at)} />
                </span>
              </div>
              <div className="seg" role="radiogroup" aria-label="Pay with USDC on">
                {(
                  [
                    ['stellar', 'Stellar'],
                    ['base', 'Base'],
                    ['sol', 'Solana'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={source === k}
                    className={source === k ? 'active' : ''}
                    disabled={k === 'sol' && !solOk}
                    title={k === 'sol' && !solOk ? 'This earlier contract takes no investors from Solana.' : undefined}
                    onClick={() => setSource(k)}
                    data-source={k}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="field">
                <label htmlFor="units">
                  How many units?{' '}
                  <span className="muted">
                    (1 unit = {unit} USDC · {left.toLocaleString()} left)
                  </span>
                </label>
                <input id="units" inputMode="numeric" value={units} onChange={(e) => setUnits(e.target.value)} />
                <div className="presets">
                  {[1, 5, 10]
                    .filter((x) => x <= left)
                    .map((x) => (
                      <button key={x} type="button" className="chip" onClick={() => setUnits(String(x))}>
                        {x}
                      </button>
                    ))}
                </div>
              </div>
              <div className="youpay">
                <div>
                  <span className="label">You pay</span>
                  <span className="v">{fmtMoney(num(usdc7), 2)} USDC</span>
                </div>
                <div>
                  <span className="label">You receive</span>
                  <span className="v">{Math.max(0, nUnits)} unit{nUnits === 1 ? '' : 's'}</span>
                </div>
              </div>
              <div className="stack gap-6">
                <span className="label">On Stellar{source === 'stellar' ? ': pays' : ': where collateral would go'}</span>
                <StellarWalletRow />
              </div>
              {source === 'base' && (
                <div className="stack gap-6">
                  <span className="label">On Base Sepolia: pays</span>
                  <BaseWalletRow />
                </div>
              )}
              {source === 'sol' && (
                <div className="stack gap-6">
                  <span className="label">On Solana devnet: pays</span>
                  <SolanaWalletRow chain="solana-devnet" />
                </div>
              )}
              {nUnits > left && <p className="xs err">Only {left} units are left.</p>}
              <button
                className="btn primary lg"
                disabled={
                  !!busy ||
                  !(nUnits > 0) ||
                  nUnits > left ||
                  !st.address ||
                  (source === 'base' && !evm.address) ||
                  (source === 'sol' && !sol.address)
                }
                onClick={() => void buy()}
                data-buy={source}
              >
                {busy === 'buy'
                  ? 'Confirm in your wallet…'
                  : !st.address
                    ? 'Connect Varial to buy'
                    : `Buy for ${fmtMoney(num(usdc7), 2)} USDC${source === 'stellar' ? '' : source === 'base' ? ' on Base' : ' on Solana'}`}
              </button>
              <p className="xs muted m-0" data-how-paid>
                {source === 'stellar'
                  ? 'Paid from your Stellar account; payouts wait in the note until you claim them.'
                  : source === 'base'
                    ? 'Burns USDC on Base for this note. Circle attests it in about 20 minutes, then anyone delivers it here; it must arrive before the book closes or it is refundable. Payouts are minted back to your Base wallet.'
                    : `Burns USDC on Solana for this note; Circle attests it in under a minute. The burn names your USDC account${solPayout ? ` ${solPayout.slice(0, 6)}…${solPayout.slice(-4)}` : ''}: coupons, redemption and refunds are minted there.`}{' '}
                {source !== 'stellar' && 'Collateral, if the note defaults, goes to your Stellar account.'}
              </p>
            </section>
          )}

          {pending.length > 0 && (
            <section className="card stack gap-8" data-pending>
              <h3>On the way from {pending.some((x) => x.chain === 'sol') ? 'Solana' : 'Base'}</h3>
              {pending.map((x) => (
                <div key={x.tx} className="spread small">
                  <span>
                    Burn{' '}
                    <a href={x.chain === 'sol' ? SOL.explorer('tx', x.tx) : `${BASE.explorer}/tx/${x.tx}`} target="_blank" rel="noreferrer" className="num">
                      {x.tx.slice(0, 6)}…{x.tx.slice(-4)}
                    </a>
                    : {x.ready ? 'attested.' : "waiting for Circle's attestation."}
                  </span>
                  <button className="btn sm" disabled={!x.ready || !st.address || !!busy} onClick={() => void deliver(x.tx, x.chain)}>
                    Deliver to Stellar
                  </button>
                </div>
              ))}
            </section>
          )}

          <section className="card stack gap-12" data-position-card>
            <h3>Your position</h3>
            {!st.address && !evm.address && !sol.address && (
              <p className="small muted m-0">Connect a wallet to see your units: Varial, a Base wallet or a Solana wallet.</p>
            )}
            {/* Once the book has closed the buy panel (and its wallet rows) is gone: holders connect here to claim. */}
            {!open && (!st.address || !evm.address || (solOk && !sol.address)) && (
              <div className="stack gap-8" data-position-wallets>
                {!st.address && (
                  <div className="stack gap-4">
                    <span className="label">On Stellar: signs every claim</span>
                    <StellarWalletRow hint="Varial, set to Testnet." />
                  </div>
                )}
                {!evm.address && (
                  <div className="stack gap-4">
                    <span className="label">Bought from Base?</span>
                    <BaseWalletRow />
                  </div>
                )}
                {solOk && !sol.address && (
                  <div className="stack gap-4">
                    <span className="label">Bought from Solana?</span>
                    <SolanaWalletRow chain="solana-devnet" />
                  </div>
                )}
              </div>
            )}
            {position('On Stellar', mineSt, () => void claimStellar(), 'stellar', 'Stellar')}
            {position('On Base Sepolia', mineBase, () => void claimBase(), 'base', 'Base', 10n)}
            {solOk && position('On Solana devnet', mineSol, () => void claimSol(), 'sol', 'Solana', 10n)}
            {(st.address || evm.address || sol.address) &&
              ![mineSt, mineBase, mineSol].some((m) => m && (m.units > 0n || m.cash > 0n || m.collateral > 0n || m.delivered > 0n)) && (
                <p className="small muted m-0">No units in the connected wallets.</p>
              )}
            {isIssuer && n.proceeds > 0n && (
              <button className="btn" disabled={!!busy} onClick={() => void takeProceeds()}>
                Withdraw proceeds ({fmtMoney(num(n.proceeds), 2)} USDC)
              </button>
            )}
            <span className="xs muted">
              Claims to Base or Solana burn USDC here and mint it there through CCTP; Varial pays the Stellar fee.
            </span>
          </section>

          {msg && (
            <div className={`notice ${msg.kind}`} role="status" data-stellar-msg={msg.kind}>
              {msg.text}{' '}
              {msg.href && (
                <a href={msg.href} target="_blank" rel="noreferrer">
                  View transaction <ExternalLink className="i ic-11" />
                </a>
              )}
            </div>
          )}
        </aside>
      </section>

      <section className="card" data-collateral>
        <div className="spread">
          <h3>Collateral and payments</h3>
          <span
            className={`pill ${status === 'defaulted' ? 'defaulted' : n.call_by > 0n || owing ? 'fixing' : finished ? 'plain' : 'live'}`}
          >
            {status === 'defaulted'
              ? 'Paid from collateral'
              : n.call_by > 0n
                ? 'Margin call'
                : owing
                  ? 'Payment due'
                  : status === 'redeemed'
                    ? 'Collateral released'
                    : status === 'cancelled'
                      ? 'Cancelled'
                      : status === 'open'
                        ? 'Before the strike'
                        : 'Secured'}
          </span>
        </div>
        {n.call_by > 0n && (
          <div className="notice warn row" role="status">
            <AlertTriangle className="i" />
            The collateral counts for less than {t.maintenance_bps / 100}% of the principal. It must be topped up by{' '}
            <When t={Number(n.call_by)} /> ({countdown(Number(n.call_by), now)}), or anyone can declare the default.
          </div>
        )}
        {owing && (
          <div className="notice warn row" role="status">
            <AlertTriangle className="i" />
            {fmtMoney(num(n.due_per_unit), 4)} USDC a unit
            {(n.deliver_due ?? 0n) > 0n && tok ? ` and ${fmtMoney(num(n.deliver_due!), 7)} ${tok.code} a unit delivered` : ''} is due by{' '}
            <When t={Number(n.due_by)} /> (
            {countdown(Number(n.due_by), now)}). Unfunded by then, the note defaults.
          </div>
        )}
        <div className="kv">
          <div>
            <span className="label">XLM locked</span>
            <span className="v">{fmtMoney(num(t.collateral_amount), 1)}</span>
          </div>
          <div>
            <span className="label">Cover now</span>
            <span className={`v${c?.short ? ' err' : ''}`} data-cover>
              {c?.pct != null ? `${c.pct.toFixed(0)}%` : '—'}
            </span>
          </div>
          <div>
            <span className="label">At issue</span>
            <span className="v">{t.initial_bps / 100}%</span>
          </div>
          <div>
            <span className="label">Margin call below</span>
            <span className="v">{t.maintenance_bps / 100}%</span>
          </div>
        </div>
        <p className="xs muted m-0">
          {cover
            ? `The XLM counts for ${fmtMoney(num(cover.value), 2)} USDC: priced at $${fmtPrice(price(cover.price))} by Reflector, counted at ${t.haircut_bps / 100}% of that, against the principal of the units ${status === 'open' ? 'on offer' : 'sold'}.`
            : finished
              ? 'The note has ended: its collateral has been released or paid out.'
              : `Waiting for a fresh XLM price from Reflector. XLM is counted at ${t.haircut_bps / 100}% of its price.`}
        </p>
        {c?.pct != null && (
          <div className="st-cover" aria-hidden="true">
            {(() => {
              const full = Math.max(c.initial, c.pct) * 1.2;
              return (
                <>
                  <i className={c.short ? 'short' : ''} style={{ width: `${Math.min(100, (c.pct / full) * 100)}%` }} />
                  <b style={{ left: `${(c.need / full) * 100}%` }} title={`Margin call below ${c.need}%`} />
                </>
              );
            })()}
          </div>
        )}
        {(status === 'open' || status === 'live' || status === 'unwinding') && (
          <div className="row flex-wrap gap-8 divider-top" data-collateral-actions>
            <span className="with-suffix maxw-160">
              <input aria-label="XLM" inputMode="decimal" value={xlmAmt} onChange={(e) => setXlmAmt(e.target.value)} />
              <span className="suffix">XLM</span>
            </span>
            <button className="btn" disabled={!!busy || !st.address || !(xlmStroops > 0n)} onClick={() => void topUp()} data-top-up>
              Add collateral
            </button>
            {isIssuer && status !== 'unwinding' && (
              <button className="btn" disabled={!!busy || !(xlmStroops > 0n)} onClick={() => void takeBack()} data-take-back>
                Take back (issuer)
              </button>
            )}
            <span className="xs muted">
              Anyone can add XLM; the issuer can take back only what is above the {t.initial_bps / 100}% level.
            </span>
          </div>
        )}

        {tok && (
          <div className="stack gap-6 divider-top" data-delivery-reserve>
            <span className="label">Delivery reserve: {deliveryLabel(tok)}</span>
            <div className="kv">
              <div>
                <span className="label">Held</span>
                <span className="v" data-reserve>
                  {fmtMoney(num(reserve), 7)} {tok.code}
                </span>
              </div>
              <div>
                <span className="label">Delivery would take</span>
                <span className="v" data-reserve-need>
                  {need ? `${fmtMoney(num(need[1]), 7)} ${tok.code}` : '—'}
                </span>
              </div>
              <div>
                <span className="label">A unit</span>
                <span className="v">{need ? `${fmtMoney(num(need[0]), 7)} ${tok.code}` : '—'}</span>
              </div>
              <div>
                <span className="label">Delivered a unit</span>
                <span className="v">{fmtMoney(num(n.delivered_per_unit ?? 0n), 7)}</span>
              </div>
            </div>
            <p className="xs muted m-0">
              Below the {t.barrier_bps / 100}% money-back line at the end, holders get {tok.code} instead of the principal:
              unit price ÷ start price a unit{status === 'open' ? ', known once the start price is fixed' : ''}. Holders on Stellar receive it in their own account; holders who bought from
              Base or Solana at the Stellar account they named. The final payment counts as made only with the tokens due:
              from this reserve first, the rest from whoever funds it. What is left goes back to the issuer when the note
              ends, and to the holders after a default.
            </p>
            {(status === 'open' || status === 'live' || status === 'unwinding') && (
              <div className="row flex-wrap gap-8" data-reserve-actions>
                <span className="with-suffix maxw-160">
                  <input
                    aria-label={`${tok.code} to add`}
                    inputMode="decimal"
                    placeholder={need && need[1] > reserve ? String(num(need[1] - reserve)) : '0'}
                    value={reserveAmt}
                    onChange={(e) => setReserveAmt(e.target.value)}
                  />
                  <span className="suffix">{tok.code}</span>
                </span>
                <button className="btn" disabled={!!busy || !st.address || !(reserveStroops > 0n)} onClick={() => void depositReserve()} data-deposit-reserve>
                  Add to the reserve
                </button>
                <span className="xs muted">Anyone can add; it cannot be taken back before the note ends.</span>
              </div>
            )}
          </div>
        )}

        <span className="label">Payment schedule</span>
        <div className="scroll-x">
          <table className="t" data-schedule>
            <thead>
              <tr>
                <th>Check</th>
                <th>Date</th>
                <th>What it decides</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {t.observations.map((at, i) => {
                const last = i === t.observations.length - 1;
                const done = finished ? i <= n.next : i < n.next;
                const due = status !== 'open' && i === n.next && n.pending;
                return (
                  <tr key={i} data-check={i + 1}>
                    <td>{i + 1}</td>
                    <td className="small">
                      <When t={Number(at)} />
                    </td>
                    <td className="small">
                      {last
                        ? `Maturity: the principal in full at or above ${t.barrier_bps / 100}%, ${tok ? `${tok.code} below (unit price ÷ start price a unit)` : 'in proportion below'}; a coupon at or above ${t.coupon_barrier_bps / 100}%`
                        : `A coupon of ${fmtMoney(num(t.coupon), 4)} USDC at or above ${t.coupon_barrier_bps / 100}%; repaid early at or above ${t.autocall_bps / 100}%`}
                    </td>
                    <td>
                      <span className={`pill ${due ? 'fixing' : done ? 'live' : 'plain'}`}>{due ? 'Payment due' : done ? 'Done' : 'To come'}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {awaitingOracle && (
          <p className="xs muted m-0" data-awaiting-oracle>
            {status === 'open' ? 'The start price' : `Check ${n.next + 1}`} is due. The oracle publishes every 5 minutes, and its
            price for {new Date(waitsFor! * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} is not out yet:
            the button appears when it is, and the notes runner usually takes this step itself within a minute or two.
          </p>
        )}
        {anyone.length > 0 && (
          <div className="stack gap-8 divider-top" data-anyone>
            <div className="row flex-wrap gap-8">
              {anyone.map((x) => (
                <button key={x.key} className="btn" disabled={!!busy || !st.address} onClick={x.f} data-run={x.key}>
                  {busy === x.key ? 'Confirm in Varial…' : x.label}
                </button>
              ))}
            </div>
            <span className="xs muted">
              Anyone can do this{st.address ? '' : ': connect Varial for the network fee'}. Funding pays from the issuer's
              unclaimed proceeds first, the rest from your account.
            </span>
          </div>
        )}
      </section>

      <PlayNote p={p} cash="USDC" schedule={sched} title="Play this note through" />
    </main>
  );
}

function Missing({ text }: { text: string }) {
  return (
    <main className="page note-page">
      <Link to="/stellar" className="small row gap-4">
        <ArrowLeft className="i" />
        Notes on Stellar
      </Link>
      <div className="notice err" role="alert">
        {text}
      </div>
    </main>
  );
}
function Loading() {
  return (
    <main className="page note-page" aria-busy="true">
      <div className="nc skeleton" />
    </main>
  );
}
