/**
 * The Stellar wallet: Freighter, one connection for the whole app (like the Solana wallet in
 * components/crosschain/solanaWallet.ts). A headless test may stand in for Freighter with
 * window.__snTestSigner = { address, sign(xdr) => signed xdr }: it signs exactly what Freighter would be asked to.
 */
import { useSyncExternalStore } from 'react';
import { PASSPHRASE } from './config';
import { loadFreighter } from './sdk';

interface TestSigner {
  address: string;
  sign(xdr: string): Promise<string>;
}
const testSigner = () => (window as unknown as { __snTestSigner?: TestSigner }).__snTestSigner;

type Snap = { address: string | null; name: string };
let snap: Snap = { address: null, name: '' };
const subs = new Set<() => void>();
const set = (next: Snap) => {
  snap = next;
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

async function connect() {
  const t = testSigner();
  if (t) return set({ address: t.address, name: 'Test signer' });
  const F = await loadFreighter().catch(() => null);
  if (!F) throw new Error('Could not load Freighter. Is the extension installed?');
  const r = await F.requestAccess();
  if (r.error || !r.address) throw new Error(r.error?.message ?? 'Freighter did not answer. Is it installed and set to Testnet?');
  set({ address: r.address, name: 'Freighter' });
}
const disconnect = () => set({ address: null, name: '' });

/** Whoever signs for the connected account: the stand-in, or Freighter. */
export function stellarSigner(): { address: string; sign(xdr: string): Promise<string> } | null {
  const address = snap.address;
  if (!address) return null;
  const t = testSigner();
  if (t) return t;
  return {
    address,
    async sign(xdr) {
      const F = await loadFreighter();
      const r = await F.signTransaction(xdr, { networkPassphrase: PASSPHRASE, address });
      if (r.error) throw new Error(typeof r.error === 'string' ? r.error : (r.error.message ?? 'Freighter refused.'));
      return r.signedTxXdr;
    },
  };
}

export function useStellarWallet() {
  const s = useSyncExternalStore(subscribe, () => snap);
  return { ...s, connect, disconnect };
}
