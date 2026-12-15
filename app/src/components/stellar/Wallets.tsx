/**
 * The wallets a Stellar note needs: Freighter on Stellar (to issue, buy with USDC on Stellar, and for every
 * transaction's network fee), the app's EVM wallet on Base Sepolia, and a Solana wallet on devnet (the app's own
 * connection, components/crosschain/solanaWallet.ts).
 */
import { useState } from 'react';
import { ExternalLink, Wallet } from 'lucide-react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import { errText, short } from '../../lib/format';
import { BASE, EXPLORER } from '../../stellar/config';
import { useStellarWallet } from '../../stellar/wallet';
import { SolanaWalletRow } from '../crosschain/SolanaWalletRow';

export function StellarWalletRow({ hint }: { hint?: string }) {
  const w = useStellarWallet();
  const [err, setErr] = useState('');
  if (w.address)
    return (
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
    );
  return (
    <>
      <div className="row gap-8 flex-wrap">
        <button
          className="btn"
          onClick={() => w.connect().then(() => setErr(''), (e) => setErr(errText(e)))}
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
