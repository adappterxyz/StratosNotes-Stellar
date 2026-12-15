/**
 * The Stellar SDK and Freighter, loaded only when a Stellar page needs them (from pinned CDN builds: the same
 * versions the standalone page used), so the rest of the app downloads nothing more. Adding Stellar to the main
 * issue flow later can swap this for npm dependencies without touching the callers.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

const SDK_URL = 'https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js';
const FREIGHTER_URL = 'https://esm.sh/@stellar/freighter-api@6.0.1';

/** The SDK's browser build (window.StellarSdk): typed loosely, used through contract.ts. */
export type Sdk = any;

let sdk: Promise<Sdk> | null = null;
export function loadSdk(): Promise<Sdk> {
  const w = window as unknown as { StellarSdk?: Sdk };
  if (w.StellarSdk) return Promise.resolve(w.StellarSdk);
  sdk ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SDK_URL;
    s.async = true;
    s.onload = () => (w.StellarSdk ? resolve(w.StellarSdk) : reject(new Error('The Stellar SDK did not load.')));
    s.onerror = () => {
      sdk = null;
      reject(new Error('Could not load the Stellar SDK.'));
    };
    document.head.appendChild(s);
  });
  return sdk;
}

export interface Freighter {
  /** True when the extension is installed in this browser (it answers the page). */
  isConnected(): Promise<{ isConnected: boolean; error?: unknown }>;
  getNetwork(): Promise<{ network: string; networkPassphrase: string; error?: unknown }>;
  requestAccess(): Promise<{ address?: string; error?: { message?: string } }>;
  signTransaction(
    xdr: string,
    opts: { networkPassphrase: string; address: string },
  ): Promise<{ signedTxXdr: string; error?: { message?: string } | string }>;
}
let freighter: Promise<Freighter> | null = null;
export const loadFreighter = (): Promise<Freighter> =>
  (freighter ??= import(/* @vite-ignore */ FREIGHTER_URL).then((m) => (m.requestAccess ? m : m.default) as Freighter));
