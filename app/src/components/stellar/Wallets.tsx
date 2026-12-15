/**
 * The wallets a Stellar note needs: Freighter on Stellar (to issue, buy with USDC on Stellar, and for every
 * transaction's network fee), the app's EVM wallet on Base Sepolia, and a Solana wallet on devnet (the app's own
 * connection, components/crosschain/solanaWallet.ts).
 */
import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Wallet } from 'lucide-react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import { errText, short } from '../../lib/format';
import { addTrustline } from '../../stellar/contract';
import { BASE, EXPLORER, FREIGHTER_INSTALL, FRIENDBOT, HORIZON, USDC_ASSET, USDC_FAUCET } from '../../stellar/config';
import { freighterInstalled, freighterNetwork, useStellarWallet } from '../../stellar/wallet';
import { SolanaWalletRow } from '../crosschain/SolanaWalletRow';

/** `forIssuer`: the issuer needs only XLM (fees and collateral), so no USDC steps. */
export function StellarWalletRow({ hint, forIssuer = false }: { hint?: string; forIssuer?: boolean }) {
  const w = useStellarWallet();
  const [err, setErr] = useState('');
  // null while checking; false when the Freighter extension is not in this browser.
  const [installed, setInstalled] = useState<boolean | null>(null);
  useEffect(() => {
    if (!w.address) void freighterInstalled().then(setInstalled);
  }, [w.address]);
  if (w.address)
    return (
      <div className="stack gap-6">
        <div className="row gap-8 flex-wrap small" data-stellar-wallet={w.address}>
          <Wallet className="i" />
          <a href={`${EXPLORER}/account/${w.address}`} target="_blank" rel="noreferrer">
            {short(w.address)} <ExternalLink className="i ic-11" />
          </a>
          <span className="xs muted">{w.name}</span>
          <button className="btn sm" onClick={w.disconnect}>
            Disconnect
          </button>
        </div>
        <StellarSetup address={w.address} usdc={!forIssuer} />
      </div>
    );
  if (installed === false)
    return (
      <div className="notice stack gap-6" data-freighter-missing>
        <span className="small">
          Notes on Stellar are signed with <b>Freighter</b>, Stellar's wallet extension, and it is not in this browser.
          Install it, create or import an account, and set it to <b>Testnet</b>.
        </span>
        <div className="row gap-8 flex-wrap">
          <a
            className="btn primary sm"
            href={FREIGHTER_INSTALL}
            target="_blank"
            rel="noreferrer"
            data-install-freighter
          >
            Install Freighter <ExternalLink className="i ic-11" />
          </a>
          <button className="btn sm" onClick={() => window.location.reload()}>
            I've installed it
          </button>
        </div>
      </div>
    );
  return (
    <>
      <div className="row gap-8 flex-wrap">
        <button
          className="btn"
          onClick={() =>
            w.connect().then(
              () => setErr(''),
              (e) => setErr(errText(e)),
            )
          }
          data-stellar-connect
        >
          <Wallet className="i" /> Connect Freighter
        </button>
        {hint && <span className="xs muted">{hint}</span>}
      </div>
      {err && <p className="xs err">{err}</p>}
    </>
  );
}

type Setup = { testnet: { name: string; testnet: boolean } | null; exists: boolean; trusts: boolean; usdc: number };

/**
 * What a new account still needs before it can use a note, one step at a time: Freighter on Testnet, the account
 * opened on testnet (Friendbot's free test XLM), a USDC trustline, and test USDC (Circle's faucet). Nothing shows once
 * all four are done.
 */
function StellarSetup({ address, usdc }: { address: string; usdc: boolean }) {
  const [s, setS] = useState<Setup | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const check = useCallback(async () => {
    const [net, acct] = await Promise.all([
      freighterNetwork(),
      fetch(`${HORIZON}/accounts/${address}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const [code, issuer] = USDC_ASSET.split(':');
    const line = acct?.balances?.find(
      (b: { asset_code?: string; asset_issuer?: string }) => b.asset_code === code && b.asset_issuer === issuer,
    );
    setS({ testnet: net, exists: !!acct, trusts: !!line, usdc: line ? Number(line.balance) : 0 });
  }, [address]);
  useEffect(() => {
    void check();
  }, [check]);
  const run = (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    setErr('');
    f()
      .then(check, (e) => setErr(errText(e)))
      .finally(() => setBusy(''));
  };
  if (!s) return null;
  const step =
    s.testnet && !s.testnet.testnet
      ? 'network'
      : !s.exists
        ? 'fund'
        : !usdc
          ? null
          : !s.trusts
            ? 'trust'
            : s.usdc === 0
              ? 'usdc'
              : null;
  if (!step) return null;
  return (
    <div className="notice stack gap-6" data-stellar-setup={step}>
      {step === 'network' && (
        <>
          <span className="small">
            Freighter is set to <b>{s.testnet!.name}</b>. Switch it to <b>Testnet</b> (Freighter, the network menu at
            the top), then check again.
          </span>
          <div className="row gap-8">
            <button className="btn sm" onClick={() => run('net', check)}>
              Check again
            </button>
          </div>
        </>
      )}
      {step === 'fund' && (
        <>
          <span className="small">
            This account is not open on Stellar testnet yet. Friendbot gives it free test XLM, which pays the network
            fees.
          </span>
          <div className="row gap-8">
            <button
              className="btn primary sm"
              disabled={!!busy}
              data-friendbot
              onClick={() =>
                run('fund', () =>
                  fetch(`${FRIENDBOT}?addr=${encodeURIComponent(address)}`).then((r) => {
                    if (!r.ok) throw new Error('Friendbot did not fund the account. Try again in a minute.');
                  }),
                )
              }
            >
              {busy === 'fund' ? 'Funding…' : 'Get test XLM'}
            </button>
          </div>
        </>
      )}
      {step === 'trust' && (
        <>
          <span className="small">
            To hold USDC, a Stellar account first adds a trustline for it: one transaction, signed in Freighter.
          </span>
          <div className="row gap-8">
            <button
              className="btn primary sm"
              disabled={!!busy}
              data-usdc-trustline
              onClick={() => run('trust', () => addTrustline(USDC_ASSET))}
            >
              {busy === 'trust' ? 'Adding…' : 'Add USDC'}
            </button>
          </div>
        </>
      )}
      {step === 'usdc' && (
        <>
          <span className="small">
            No test USDC yet. Circle's faucet sends some: pick <b>Stellar</b> and <b>Testnet</b>, and paste this
            account.
          </span>
          <div className="row gap-8 flex-wrap">
            <a className="btn primary sm" href={USDC_FAUCET} target="_blank" rel="noreferrer" data-usdc-faucet>
              Get test USDC <ExternalLink className="i ic-11" />
            </a>
            <button className="btn sm" onClick={() => void navigator.clipboard?.writeText(address)}>
              Copy account
            </button>
            <button className="btn sm" disabled={!!busy} onClick={() => run('usdc', check)}>
              Check again
            </button>
          </div>
        </>
      )}
      {err && <p className="xs err">{err}</p>}
    </div>
  );
}

export function BaseWalletRow() {
  const { address } = useAccount();
  const { openConnectModal } = useConnectModal();
  if (address)
    return (
      <div className="row gap-8 flex-wrap small" data-base-wallet={address}>
        <Wallet className="i" />
        <a href={`${BASE.explorer}/address/${address}`} target="_blank" rel="noreferrer">
          {short(address)} <ExternalLink className="i ic-11" />
        </a>
        <span className="xs muted">the wallet connected at the top</span>
      </div>
    );
  return (
    <div className="row gap-8 flex-wrap">
      <button className="btn" onClick={openConnectModal} disabled={!openConnectModal}>
        <Wallet className="i" /> Connect a wallet
      </button>
    </div>
  );
}

/** All three, as rows of a card. */
export function WalletsCard() {
  return (
    <section className="card stack gap-12" data-stellar-wallets>
      <h3>Your wallets</h3>
      <div className="stack gap-6">
        <span className="label">On Stellar testnet</span>
        <StellarWalletRow hint="Freighter, set to Testnet." />
      </div>
      <div className="stack gap-6">
        <span className="label">On Base Sepolia</span>
        <BaseWalletRow />
      </div>
      <div className="stack gap-6">
        <span className="label">On Solana devnet</span>
        <SolanaWalletRow chain="solana-devnet" />
      </div>
    </section>
  );
}
