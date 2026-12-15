#!/usr/bin/env node
/**
 * Drive the app page (landing/public/stellar/) in headless Chromium against the live testnet contract.
 *
 *   node stellar/scripts/page-check.mjs
 *
 * Freighter cannot run headless, so the page is given a stand-in signer (window.__snTestSigner): a throwaway
 * testnet account made in the browser, funded by Friendbot, given a USDC trustline and 1 USDC from FUNDER (a CLI
 * identity, default sn-investor). The stand-in signs exactly the transactions the page builds for Freighter.
 *
 * What it does, in order, each step through the page's own buttons:
 *   1. connects, issues a note (BTC, book open 10 minutes) and checks it appears with its collateral cover;
 *   2. buys 2 units of it;
 *   3. adds 5 XLM of collateral, then takes 5 back as the issuer;
 *   4. buys 1 unit of note STALL_NOTE (a note on an asset the oracle never prices, issued with the CLI), waits for its
 *      strike time plus its stall time, cancels it with the page's button and claims the refund;
 *   5. fixes the start price of the note from step 1 once its time has come.
 * Margin calls and the unwind of a live note are not reachable from a page test: they need the price of XLM to
 * fall, or an oracle that stops mid-note (the contract's tests cover both).
 *
 * Environment: PORT (default 8791), FUNDER, STALL_NOTE (skip step 4 when unset), SHOTS (a folder for screenshots).
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT ?? 8791);
const FUNDER = process.env.FUNDER ?? 'sn-investor';
const STALL_NOTE = process.env.STALL_NOTE;
const SHOTS = process.env.SHOTS;
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const root = new URL('../../landing/public/', import.meta.url).pathname;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const http = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
await wait(1000);
const browser = await chromium.launch();
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.on('pageerror', (e) => log('page error:', e.message));
  await page.goto(`http://127.0.0.1:${PORT}/stellar/`);
  await page.waitForFunction(() => window.StellarSdk);

  // A throwaway account, made and kept inside the page; its secret never leaves it.
  const address = await page.evaluate(async () => {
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

  const status = async (id) => (await page.locator(`[data-status="${id}"]`).textContent())?.trim();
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

  // 1. Connect and issue.
  await page.click('#st-connect');
  await until('connected', async () => (await page.textContent('#st-wallet')).includes('connected'));
  await until('XLM price', async () => /XLM is at/.test(await page.textContent('#issue-need')));
  await page.fill('#issue [name=open]', '10');
  await page.fill('#issue [name=checks]', '2');
  await page.fill('#issue [name=gap]', '5');
  await page.fill('#issue [name=cap]', '5');
  const before = await page.locator('[data-note]').count();
  await page.click('#issue-btn');
  const issued = await until('issued', async () => {
    const t = await page.textContent('#issue-status');
    if (/not valid|refused|failed|cover/i.test(t) && !/Issued/.test(t)) throw new Error(t);
    return /Issued: note (\d+)/.exec(t)?.[1];
  });
  log(`1. issued note ${issued}:`, (await page.textContent('#issue-status')).trim());
  await until('new note listed', async () => (await page.locator('[data-note]').count()) > before);
  const cover = (await page.locator(`[data-note="${issued}"] .cover`).textContent()).replace(/\s+/g, ' ').trim();
  log('   cover shown:', cover.slice(0, 160));
  await shot('1-issued');

  // 2. Buy 2 units.
  await page.fill(`[data-units="st:${issued}"]`, '2');
  await page.click(`[data-buy="st:${issued}"]`);
  await until('bought', async () => (await status(issued)) === 'Bought 2 units.');
  log('2.', await status(issued), '·', (await page.locator(`[data-note="${issued}"] .act`).first().textContent()).match(/You hold \d+ units/)?.[0]);

  // 3. Add 5 XLM, then take 5 back.
  const locked = async () => (await page.locator(`[data-note="${issued}"] .facts`).textContent()).match(/Collateral locked([\d.,]+) XLM/)?.[1];
  const xlm0 = await locked();
  await page.fill(`[data-xlm="${issued}"]`, '5');
  await page.click(`[data-topup="${issued}"]`);
  await until('topped up', async () => (await status(issued))?.startsWith('Added 5 XLM'));
  const xlm1 = await locked();
  await page.fill(`[data-xlm="${issued}"]`, '5');
  await page.click(`[data-withdraw="${issued}"]`);
  await until('withdrawn', async () => (await status(issued))?.startsWith('Took back 5 XLM'));
  log(`3. collateral ${xlm0} -> ${xlm1} -> ${await locked()} XLM`);
  await shot('3-collateral');

  // 4. The stall exit: buy into a note the oracle never prices, wait, cancel, claim.
  if (STALL_NOTE) {
    await page.fill(`[data-units="st:${STALL_NOTE}"]`, '1');
    await page.click(`[data-buy="st:${STALL_NOTE}"]`);
    await until('bought stall note', async () => (await status(STALL_NOTE)) === 'Bought 1 units.');
    log(`4. bought 1 unit of note ${STALL_NOTE}; waiting for its strike and stall time`);
    const cancel = page.locator(`[data-run="unwind:${STALL_NOTE}"]`);
    await until('cancel button', async () => (await cancel.count()) > 0, 40 * 60_000); // the page re-reads every minute
    await shot('4-stalled');
    await cancel.click();
    await until('cancelled', async () => (await status(STALL_NOTE))?.startsWith('Done:'), 180_000);
    const claim = page.locator(`[data-claim="st:${STALL_NOTE}"]`);
    await until('claimable', async () => !(await claim.isDisabled()));
    await claim.click();
    await until('claimed', async () => (await status(STALL_NOTE)) === 'Claimed.');
    log(`   note ${STALL_NOTE} cancelled and the unit's price claimed back`);
  }

  // 5. Fix the start price of the first note once its book has closed.
  const fix = page.locator(`[data-run="fix_strike:${issued}"]`);
  await until('fix button', async () => (await fix.count()) > 0, 20 * 60_000);
  await fix.click();
  await until('fixed', async () => (await status(issued))?.startsWith('Done:'), 180_000);
  log(`5. note ${issued}:`, (await page.locator(`[data-note="${issued}"] .tag`).first().textContent()).trim());
  await shot('5-live');
} catch (e) {
  failed = true;
  log('FAILED:', e.message);
} finally {
  await browser.close();
  http.kill();
}
process.exit(failed ? 1 : 0);
