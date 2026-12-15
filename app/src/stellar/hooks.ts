/** Live reads for the Stellar pages: the notes of a contract, one note with a holder's position, XLM's price. */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ORACLE, oracleOf } from './config';
import { lastPrice, readMine, readNote, readNotes, type Holder, type NoteRow } from './contract';
import { pendingStore } from './cctp';

/** Re-run `load` every `ms` and whenever `reload()` is called; keeps the last good value through a failed read. */
function usePoll<T>(load: () => Promise<T>, ms: number, deps: unknown[]) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    const run = () =>
      load().then(
        (v) => live && (setData(v), setError('')),
        (e) => live && setError(String((e as Error)?.message ?? e)),
      );
    void run();
    const t = setInterval(run, ms);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [...deps, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const reload = useCallback(() => setTick((x) => x + 1), []);
  return { data, error, reload };
}

export const useStellarNotes = (contract: string) => {
  const r = usePoll(() => readNotes(contract), 30_000, [contract]);
  return { notes: r.data, error: r.error, reload: r.reload };
};

export const useStellarNote = (contract: string, id: number) => {
  const r = usePoll<NoteRow>(() => readNote(contract, id), 20_000, [contract, id]);
  return { row: r.data, error: r.error, reload: r.reload };
};

export interface Mine {
  units: bigint;
  cash: bigint;
  collateral: bigint;
  /** Delivered tokens claimable (v5, physical settlement). */
  delivered: bigint;
  /** A remote holder's Stellar account for collateral and delivered tokens. */
  collateralTo: string | null;
}
/** A holder's units and claims on a note (undefined while there is no holder). */
export function useMine(contract: string, id: number, h: Holder | null, bump: number) {
  const key = h ? (h.kind === 'stellar' ? h.address : `${h.domain}:${Array.from(h.bytes).join(',')}`) : '';
  const r = usePoll<Mine | null>(() => (h ? readMine(contract, id, h) : Promise.resolve(null)), 30_000, [contract, id, key, bump]);
  return r.data ?? null;
}

/** XLM in USD, from Reflector, every minute. */
export function useXlmPrice(): number | null {
  const r = usePoll(() => lastPrice(ORACLE, 'XLM'), 60_000, []);
  return r.data ?? null;
}

/** An underlying's latest price on Reflector (USD), read every minute. */
export function useUnderlyingPrice(symbol: string): number | null {
  const r = usePoll(() => lastPrice(oracleOf(symbol), symbol), 60_000, [symbol]);
  return r.data ?? null;
}

/** Burns waiting for Circle's attestation, checked every 20 seconds while a Stellar page is open. */
export function usePending() {
  const list = useSyncExternalStore(pendingStore.subscribe, pendingStore.get);
  useEffect(() => {
    const t = setInterval(() => void pendingStore.refresh(), 20_000);
    void pendingStore.refresh();
    return () => clearInterval(t);
  }, []);
  return list;
}
