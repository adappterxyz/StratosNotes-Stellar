#!/usr/bin/env node
/**
 * Drive the Stellar pages of the app (app/src/pages/StellarIssue.tsx, StellarNote.tsx) in headless Chromium against
 * the live testnet contract.
 *
 *   node stellar/scripts/page-check.mjs
 *
 * It starts the app's dev server (PORT, default 5192; the API proxied to https://notes.markets) unless APP names one
 * already running. Freighter cannot run headless, so the page is given a stand-in signer (window.__snTestSigner): a
 * throwaway testnet account made in the browser, funded by Friendbot, given a USDC trustline and 1 USDC from FUNDER (a
 * CLI identity, default sn-investor). The stand-in signs exactly the transactions the page builds for Freighter.
 *
 * What it does, in order, each step through the pages' own buttons:
 *   1. walks the five issue steps (Basics, Terms, Schedule, Collateral, Review & issue): a BTC note, 2 checks 5 minutes
 *      apart, 5 units of 0.1 USDC, the book open 10 minutes, the XLM filled in for the cover at issue; issues it;
 *   2. opens the new note's page and buys 2 units with USDC on Stellar; checks the position shows them;
 *   3. adds 5 XLM of collateral, then takes 5 back as the issuer;
 *   3b. with SETTLE=physical (the default): the note was issued with "The asset itself" (BTC, notes.markets' test
 *      stand-in); the page adds the BTC trustline to the stand-in account, STANDIN (default sn-standin) mints it 0.001
 *      BTC, and the page adds 0.0005 to the note's delivery reserve;
 *   4. unless SKIP_STRIKE is set, waits for the book to close and fixes the start price with the page's button.
 * Buying from Base or Solana, margin calls and unwinds are not driven here (cctp.ts and solana.ts run the CCTP legs;
 * the contract's tests cover margin calls and unwinds).
 *
 * Environment: APP, PORT, FUNDER, SHOTS (a folder for screenshots), SKIP_STRIKE, SETTLE (physical or cash), STANDIN.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT ?? 5192);
const FUNDER = process.env.FUNDER ?? 'sn-investor';
const SHOTS = process.env.SHOTS;
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const PHYSICAL = (process.env.SETTLE ?? 'physical') === 'physical';
const STANDIN = process.env.STANDIN ?? 'sn-standin';
const BTC_STANDIN = 'CDGTPC6VA7RFJWK2YVXWGSNFHBEITHDJL4Z5HJUAXGVLK2D74ZB2T6CS';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

let server = null;
let APP = process.env.APP;
if (!APP) {
  const appDir = new URL('../../app/', import.meta.url).pathname;
  server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
    cwd: appDir,
    env: { ...process.env, VITE_API_PROXY: 'https://notes.markets' },
    stdio: 'ignore',
  });
  APP = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 60; i++) {
    if (await fetch(APP).then((r) => r.ok, () => false)) break;
    await wait(1000);
  }
}

const browser = await chromium.launch();
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.on('pageerror', (e) => log('page error:', e.message));
  const until = async (what, f, ms = 120_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await f().catch(() => null);
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out: ${what}`);
      await wait(2000);
    }
  };
  const shot = async (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  const link = async (sel = '[data-stellar-msg] a') =>
    ((await page.locator(sel).first().getAttribute('href').catch(() => '')) ?? '').split('/').pop();
  const text = async (sel) => ((await page.locator(sel).first().textContent()) ?? '').replace(/\s+/g, ' ').trim();

  await page.goto(`${APP}/stellar/issue?step=0`);
  await page.waitForSelector('[data-stellar-issue-step="0"]');
  // The SDK the app loads for Stellar, then a throwaway account kept inside the page; its secret never leaves it.
  const address = await page.evaluate(async () => {
    if (!window.StellarSdk)
      await new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js';
        s.onload = ok;
        s.onerror = no;
        document.head.appendChild(s);
      });
    const S = window.StellarSdk;
    const kp = S.Keypair.random();
    const r = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    if (!r.ok) throw new Error(`friendbot: ${r.status}`);
    const horizon = new S.Horizon.Server('https://horizon-testnet.stellar.org');
    const account = await horizon.loadAccount(kp.publicKey());
    const usdc = new S.Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
    const tx = new S.TransactionBuilder(account, { fee: '10000', networkPassphrase: S.Networks.TESTNET })
      .addOperation(S.Operation.changeTrust({ asset: usdc }))
      .setTimeout(60)
      .build();
    tx.sign(kp);
    await horizon.submitTransaction(tx);
    window.__snTestSigner = {
      address: kp.publicKey(),
      sign: async (xdr) => {
        const t = S.TransactionBuilder.fromXDR(xdr, S.Networks.TESTNET);
        t.sign(kp);
        return t.toXDR();
      },
    };
    return kp.publicKey();
  });
  log('stand-in account', address);
  execFileSync('stellar', ['contract', 'invoke', '--id', USDC, '--network', 'testnet', '--source', FUNDER, '--',
    'transfer', '--from', FUNDER, '--to', address, '--amount', '10000000'], { stdio: 'ignore' });
  log('funded with 1 USDC by', FUNDER);

  // 1. The five steps. Each Continue is the page's own; the step lives in the address.
  const next = async (step) => {
    await page.click('[data-continue]');
    await page.waitForSelector(`[data-stellar-issue-step="${step}"]`);
  };
  await page.click('[data-underlying="BTC"]');
  await page.getByRole('radio', { name: PHYSICAL ? 'The asset itself' : 'Cash' }).click();
  log('   settlement:', await text('[data-settlement-hint]'));
  await shot('step-1-basics');
  await next(1);
  await page.fill('#iw-obs', '2');
  await shot('step-2-terms');
  await next(2);
  await page.fill('#is-unit', '0.1');
  await page.fill('#is-size', '5');
  await page.fill('#is-strike', '10');
  await page.fill('#is-every', '5');
  await shot('step-3-schedule');
  await next(3);
  await until('XLM filled in', async () => /counts for \d+%/.test(await text('[data-xlm-cover]')));
  await page.getByRole('button', { name: /Fast demo/ }).click();
  log('   collateral:', await text('[data-xlm-cover]'));
  if (PHYSICAL) log('   delivery reserve:', await text('[data-delivery-reserve] strong'));
  await shot('step-4-collateral');
  await next(4);
  await page.click('[data-stellar-connect]');
  await until('connected', async () => (await page.locator('[data-stellar-wallet]').count()) > 0);
  await page.click('[data-issue-stellar]');
  const issued = await until('issued', async () => {
    if ((await page.locator('[data-stellar-issue] .notice.err').count()) > 0) throw new Error(await text('[data-stellar-issue] .notice.err'));
    return page.locator('[data-issued]').getAttribute('data-issued');
  }, 180_000);
  log(`1. issued note ${issued}:`, await text('[data-issued]'), 'tx', await link('[data-issued] a[href*="/tx/"]'));
  await shot('step-5-issued');

  // 2. The note's page; buy 2 units with USDC on Stellar.
  await page.getByRole('link', { name: 'Open the note' }).click();
  await page.waitForSelector(`[data-stellar-note-page="${issued}"]`);
  await until('note read', async () => (await page.locator('[data-subscribe]').count()) > 0, 60_000);
  log('   cover shown:', await text('[data-cover]'));
  await page.fill('#units', '2');
  await page.click('[data-buy="stellar"]');
  await until('bought', async () => (await text('[data-stellar-msg]')).startsWith('Bought 2 units'));
  await until('position', async () => (await text('[data-position="stellar"] [data-units]')) === '2', 60_000);
  log('2.', await text('[data-stellar-msg]'), 'tx', await link(), '· position:', await text('[data-position="stellar"] [data-units]'), 'units');
  await shot('note-bought');

  // 3. Add 5 XLM, then take 5 back.
  await page.fill('[data-collateral-actions] input', '5');
  await page.click('[data-top-up]');
  await until('topped up', async () => (await text('[data-stellar-msg]')).startsWith('Added 5 XLM'));
  log('3.', await text('[data-stellar-msg]'));
  await page.click('[data-take-back]');
  await until('withdrawn', async () => (await text('[data-stellar-msg]')).startsWith('Took back 5 XLM'));
  log('  ', await text('[data-stellar-msg]'));
  await shot('note-collateral');

  // 3b. Physical settlement: the trustline from the page, a little stand-in BTC, then a reserve deposit from the page.
  if (PHYSICAL) {
    log('   reserve shown:', await text('[data-delivery-reserve] [data-reserve]'));
    await until('trustline button', async () => (await page.locator('[data-add-trustline]').count()) > 0, 60_000);
    await page.click('[data-add-trustline]');
    await until('trusted', async () => (await text('[data-stellar-msg]')).startsWith('Your account can now hold BTC'));
    log('3b.', await text('[data-stellar-msg]'), 'tx', await link());
    execFileSync('stellar', ['contract', 'invoke', '--id', BTC_STANDIN, '--network', 'testnet', '--source', STANDIN, '--',
      'mint', '--to', address, '--amount', '10000'], { stdio: 'ignore' });
    log('   minted 0.001 stand-in BTC to it by', STANDIN);
    await page.fill('[data-reserve-actions] input', '0.0005');
    await page.click('[data-deposit-reserve]');
    await until('reserve added', async () => (await text('[data-stellar-msg]')).startsWith('Added 0.0005 BTC'));
    await until('reserve read', async () => (await text('[data-reserve]')).startsWith('0.0005'), 60_000);
    log('  ', await text('[data-stellar-msg]'), 'tx', await link(), '· held:', await text('[data-reserve]'));
    await shot('note-reserve');
  }

  // 4. Fix the start price once the book has closed (the page re-reads the note every 20 seconds).
  if (!process.env.SKIP_STRIKE) {
    const fix = page.locator('[data-run="fix_strike"]');
    await until('fix button', async () => (await fix.count()) > 0, 20 * 60_000);
    await until('fixed', async () => {
      if ((await fix.count()) && !(await fix.isDisabled())) await fix.click();
      const m = await text('[data-stellar-msg]');
      if (m.startsWith('Start price fixed')) return m;
      if (/oracle/i.test(m)) log('   waiting for the oracle:', m);
      return null;
    }, 10 * 60_000);
    log('4.', await text('[data-stellar-msg]'), '· status:', await text('[data-countdown]'));
    await shot('note-live');
  }
} catch (e) {
  failed = true;
  log('FAILED:', e.message);
} finally {
  await browser.close();
  server?.kill();
}
process.exit(failed ? 1 : 0);
