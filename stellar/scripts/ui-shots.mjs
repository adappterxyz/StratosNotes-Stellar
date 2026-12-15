#!/usr/bin/env node
/**
 * Screenshots of the Stellar pages next to the main issue flow's, to compare their look:
 *
 *   APP=http://127.0.0.1:5191 SHOTS=/some/folder [NOTE=2] node stellar/scripts/ui-shots.mjs
 *
 * APP is the app (npm -w app run dev, with VITE_API_PROXY=https://notes.markets for the API). Takes, for each of the
 * five steps, stellar-step-N.png and main-step-N.png (a Phoenix on Robinhood Chain), then the Stellar notes list and
 * note NOTE's page. Read only: nothing is signed.
 */
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const APP = process.env.APP ?? 'http://127.0.0.1:5191';
const SHOTS = process.env.SHOTS ?? 'shots';
const NOTE = process.env.NOTE ?? '2';
mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const shot = async (name) => {
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  console.log('shot', name);
};
for (let s = 0; s <= 4; s++) {
  await page.goto(`${APP}/stellar/issue?step=${s}`);
  await shot(`stellar-step-${s}`);
  await page.goto(`${APP}/issue?chain=robinhood-testnet&product=phoenix&step=${s}`);
  await shot(`main-step-${s}`);
}
await page.goto(`${APP}/issue`);
await shot('issue-chooser');
await page.goto(`${APP}/stellar`);
await page.waitForSelector('[data-stellar-note]', { timeout: 60_000 }).catch(() => {});
await shot('stellar-list');
await page.goto(`${APP}/stellar/note/${NOTE}`);
await page.waitForSelector('[data-stellar-note-page]', { timeout: 60_000 }).catch(() => {});
await shot('stellar-note');
console.log(errors.length ? `page errors: ${errors.join(' | ')}` : 'no page errors');
await browser.close();
