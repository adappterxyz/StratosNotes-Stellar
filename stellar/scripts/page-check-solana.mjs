#!/usr/bin/env node
/**
 * Drive the app page's Solana flow (landing/public/stellar/) in headless Chromium, against the live contracts:
 * Solana devnet and Stellar testnet, Circle's real attestations.
 *
 *   BUY_NOTE=2 CLAIM_NOTE=1 node stellar/scripts/page-check-solana.mjs
 *
 * Wallets cannot run headless, so the page is given two stand-ins that sign exactly what the page builds:
 *   - Stellar (window.__snTestSigner): a throwaway testnet account made in the browser and funded by Friendbot.
 *     It pays the Stellar fees (delivery, claim) and is the account named for collateral.
 *   - Solana (window.__snTestSolana): the page hands the serialized transaction to this script, which signs it with
 *     SOLANA_KEY (default ~/.config/solana/id.json) and hands it back. The key stays in Node, never in the page.
 *
 * Steps, each through the page's own buttons:
 *   1. connect both wallets; the page shows the wallet's associated USDC account as where payouts go;
 *   2. on BUY_NOTE (open), check the payout account the buy panel names, buy 1 unit from Solana (a real burn on
 *      devnet), wait for Circle's attestation, deliver it to Stellar, and see the unit recorded;
 *   3. on CLAIM_NOTE (skipped when unset), wait until USDC is claimable for the Solana wallet, claim it: the page burns
 *      on Stellar, waits for Circle, and mints on Solana with `receive_message`. The script reads the USDC account's
 *      balance before and after.
 *
 * Environment: PORT (default 8792), NOTES (the contract; default the page's), SHOTS (a folder for screenshots).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { chromium } from 'playwright';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';

const PORT = Number(process.env.PORT ?? 8792);
const BUY_NOTE = process.env.BUY_NOTE;
const CLAIM_NOTE = process.env.CLAIM_NOTE;
const SHOTS = process.env.SHOTS;
const root = new URL('../../landing/public/', import.meta.url).pathname;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const kp = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync((process.env.SOLANA_KEY ?? '~/.config/solana/id.json').replace(/^~/, homedir()), 'utf8'))),
);
const USDC = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const ata = PublicKey.findProgramAddressSync(
  [kp.publicKey.toBuffer(), new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA').toBuffer(), USDC.toBuffer()],
  new PublicKey('ATokenGPvbdGVxr1b2hYZzsjVhv1T9oKoQ2EhPqmWbFB'),
)[0];
const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
const ataBalance = async () => (await conn.getTokenAccountBalance(ata).catch(() => null))?.value.uiAmountString ?? 'no account';

const http = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
await wait(1000);
const browser = await chromium.launch();
let failed = false;
const signed = [];
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  page.on('pageerror', (e) => log('page error:', e.message));
  await page.exposeFunction('__snSolSign', (b64) => {
    const tx = Transaction.from(Buffer.from(b64, 'base64'));
    signed.push(tx.instructions.map((i) => i.programId.toBase58()).join(','));
    tx.partialSign(kp);
    return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64');
  });
  await page.addInitScript((pub) => {
    window.__snTestSolana = { publicKey: pub, sign: (b64) => window.__snSolSign(b64) };
  }, kp.publicKey.toBase58());
  await page.goto(`http://127.0.0.1:${PORT}/stellar/${process.env.NOTES ? `?contract=${process.env.NOTES}` : ''}`);
  await page.waitForFunction(() => window.StellarSdk);

  const address = await page.evaluate(async () => {
    const S = window.StellarSdk;
    const k = S.Keypair.random();
    const r = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`);
    if (!r.ok) throw new Error(`friendbot: ${r.status}`);
    window.__snTestSigner = {
      address: k.publicKey(),
      sign: async (xdr) => {
        const t = S.TransactionBuilder.fromXDR(xdr, S.Networks.TESTNET);
        t.sign(k);
        return t.toXDR();
      },
    };
    return k.publicKey();
  });
  log('Stellar stand-in', address, '· Solana wallet', kp.publicKey.toBase58(), '· its USDC account', ata.toBase58());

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

  // 1. Connect.
  await page.click('#st-connect');
  await until('Stellar connected', async () => (await page.textContent('#st-wallet')).includes('connected'));
  await page.click('#sol-connect');
  const solText = await until('Solana connected', async () => {
    const t = await page.textContent('#sol-wallet');
    return t.includes('connected') && t;
  });
  log('1.', solText.trim());
  if (!solText.includes(ata.toBase58().slice(0, 6))) throw new Error('the page does not show the associated USDC account');

  // 2. Buy from Solana, deliver.
  if (BUY_NOTE) {
    const shown = await until('payout shown', async () => page.textContent(`[data-payout-shown="${BUY_NOTE}"]`));
    log(`2. the buy panel of note ${BUY_NOTE} names ${shown} for payouts`, shown === ata.toBase58() ? '(the wallet’s associated account)' : '(NOT the associated account)');
    if (shown !== ata.toBase58()) throw new Error('wrong payout account shown');
    await shot('2-buy-panel');
    await page.fill(`[data-units="sol:${BUY_NOTE}"]`, '1');
    await page.click(`[data-buy="sol:${BUY_NOTE}"]`);
    const burned = await until('burned', async () => {
      const t = await status(BUY_NOTE);
      if (/bad|failed|less than/i.test(t) && !/Burned/.test(t)) throw new Error(t);
      return t.startsWith('Burned on Solana') && t;
    }, 180_000);
    log('   ', burned);
    const tx = await page.evaluate(() => JSON.parse(localStorage.getItem('sn-stellar-pending')).at(-1).tx);
    log('    Solana burn', tx);
    const deliver = page.locator(`[data-deliver="${tx}"]`);
    await until('attested', async () => !(await deliver.isDisabled()), 10 * 60_000);
    await deliver.click();
    await until('delivered', async () => (await status(BUY_NOTE))?.startsWith('Delivered'), 180_000);
    const holds = (await page.locator(`[data-note="${BUY_NOTE}"] .act`).nth(2).textContent()).match(/holds \d+ units/)?.[0];
    log('   ', await status(BUY_NOTE), '·', holds);
    await shot('2-delivered');
  }

  // 3. Claim to Solana.
  if (CLAIM_NOTE) {
    const before = await ataBalance();
    const claim = page.locator(`[data-claim="sol:${CLAIM_NOTE}"]`);
    await until('claimable', async () => (await claim.count()) > 0 && !(await claim.isDisabled()), 30 * 60_000);
    const owed = (await page.locator(`[data-note="${CLAIM_NOTE}"] .act`).nth(2).textContent()).match(/Claimable: [\d.,]+ USDC/)?.[0];
    log(`3. note ${CLAIM_NOTE}: ${owed}; USDC account holds ${before}`);
    await claim.click();
    const paid = await until('paid', async () => {
      const t = await status(CLAIM_NOTE);
      if (/failed|refused|not attested/i.test(t)) throw new Error(t);
      return t.startsWith('Paid') && t;
    }, 20 * 60_000);
    log('   ', paid, `· USDC account now holds ${await ataBalance()}`);
    await shot('3-claimed');
  }
  log('Solana transactions the stand-in signed (programs):', signed.join(' | '));
} catch (e) {
  failed = true;
  log('FAILED:', e.message);
} finally {
  await browser.close();
  http.kill();
}
process.exit(failed ? 1 : 0);
