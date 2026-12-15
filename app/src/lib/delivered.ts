/**
 * What a physically settled note delivers below its money-back line, in words, for the story, listing and plain-terms
 * text. The main app's physical notes deliver stock tokens ("the stock"); a Stellar note delivers its underlying's
 * token on Stellar (stellar/config.ts DELIVERY), named as itself: "ETH (notes.markets' test ETH)", "EURC (Circle)",
 * "XLM". `short` fits in a parenthesis ("paid in ETH"), `long` in a sentence ("you get ETH (...) instead").
 */
import type { ProductParams } from '@sn/core';
import { deliveryOf } from '../stellar/config';

export function deliveredOf(p: Pick<ProductParams, 'underlyings'>): { short: string; long: string } {
  const us = p.underlyings ?? [];
  const onStellar = us.length > 0 && us.every((u) => u.feedChain === 'stellar-testnet');
  if (!onStellar) return { short: 'the stock', long: 'the stock' };
  const sym = us[0].symbol;
  const t = deliveryOf(sym);
  if (!t) return { short: sym, long: sym };
  const long =
    t.kind === 'standin' ? `${t.code} (notes.markets' test ${t.code})` : t.kind === 'circle' ? `${t.code} (Circle's)` : t.code;
  return { short: t.code, long };
}
