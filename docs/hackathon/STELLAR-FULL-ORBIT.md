# Stellar Hacks: Full Orbit

This repository is the notes.markets entry for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail)
(Stellar Development Foundation, on DoraHacks).

## What counts as the entry

The rules count only work done in the submission period, 14 December 2026 16:00 UTC to 29 December 2026 20:00 UTC.

- The tag `pre-stellar-hacks` marks notes.markets as it stood before the period: structured notes on Base Sepolia,
  Robinhood Chain testnet, BNB Chain testnet and Solana devnet. That code is prior work and is not part of the entry.
- Everything committed after `pre-stellar-hacks`, other than this file, is the entry. See it with
  `git log pre-stellar-hacks..HEAD` or `git diff pre-stellar-hacks..HEAD`.

The entry is in [`stellar/`](../../stellar/README.md) (the contract, its tests and scripts) and
the app's Stellar pages (`app/src/pages/Stellar*.tsx`, `app/src/stellar/`, at [notes.markets/stellar](https://notes.markets/stellar)). It connects Reflector's price feeds with Circle CCTP: a note on Stellar
that investors on Base and on Solana can buy and be paid from, each on their own chain.

## What a submission needs

From the event page, as given by the organiser on 13 December 2026. The Official Rules on DoraHacks cover who can
enter and how winners are verified and paid.

- **An open-source repo.** A public GitHub, GitLab or Bitbucket repository with the full source code and a clear
  README: what it does, who it is for, and how to run it. Anything unfinished or mocked must be said to be so.
- **Something that runs on Stellar.** Testnet or mainnet, with contract IDs or a few transaction hashes so judges
  can verify it.
- **Clear run instructions.** Judges clone and run the project: setup steps, environment variables (no secrets) and
  the one command that starts the demo, in a "How to run" section of the README or an `AGENTS.md` file. A live link
  works too.
- A demo video is optional.

Any project on Stellar qualifies; the page invites entries that connect two of the year's additions to Stellar
(among them price oracles from Chainlink, Pyth, RedStone and Reflector; tokenized funds and treasuries; new
stablecoins; Circle CCTP, Axelar and LayerZero; x402 payments for agents).

Judging, from a third-party listing and not confirmed on the event page: working product 30, innovation 25, market
fit 25, code quality 20.

## Demo video (under 3 minutes)

Recorded against the live testnet contract `CDQG2L4XOFILIFCJG6PJE6B23PR2XADLN6TSTBFOFGOFIFTRQZN246U3` (v5: v4 plus
physical settlement; v4 `CAIIR3KICS2DPESJYX3Y465X6BUBPYBNSCKAISXI2Z3OUZR6ZHDY3XGV` is the "Earlier (v4)" switch) with the
app's Stellar pages (`/stellar`, from the app's dev server or its hosted address), Varial (formerly Freighter) on Testnet, Phantom (or Solflare)
on Devnet with Circle faucet USDC, and a Base Sepolia wallet. Notes 3 and 5 below are on the earlier contract (v3,
the "Earlier (v3)" switch on `/stellar`), which keeps running.

| Time | On screen | Said |
|---|---|---|
| 0:00 | `/stellar`: the notes as cards, then v4 note 2's page with its Stellar / Base / Solana buy switch | "A structured note that lives on Stellar: one Soroban contract issues it, sells it for USDC, prices it with Reflector and pays it. Investors on Base and on Solana buy it and are paid on their own chain through Circle's CCTP." |
| 0:12 | "Issue a note" in the Stellar pages' own bar. Step 1, Basics: Income while it holds, BTC from Reflector; below the money-back line, pick **The asset itself** (its hint: BTC on Stellar, to each holder's own account or the Stellar account a Base or Solana buyer named) | "Issuing on Stellar is the same five steps as every network in the app. The underlying is any Reflector feed. Below the money-back line it can pay cash, or the asset itself: the underlying's token on Stellar, to every holder, whether they bought on Stellar or from another chain." |
| 0:22 | Step 2, Terms (coupon, coupon line, early repayment, money-back line); step 3, Schedule (unit, units, book close, checks on Reflector's 5-minute grid) | "The terms and the schedule, with the preview investors will see beside them." |
| 0:32 | Step 4, Collateral: XLM's live Reflector price, the XLM filled in for 150% cover, the 120% margin call line, and the delivery reserve the note will need | "The XLM it locks is valued with Reflector's XLM price after a haircut: the page fills in how much covers the whole book at 150%. For physical settlement the issuer also keeps a reserve of the token: the final payment only counts with it." |
| 0:42 | Step 5, Review & issue: the term sheet and what the issuer commits to; Varial signs; Open the note | "The contract refuses a note whose collateral does not cover the book. Here it is: open, with its cover against the principal and the line where a margin call starts." |
| 0:55 | The note page: buy 2 units with Stellar USDC; Your position shows them | "Anyone buys units for USDC on Stellar." |
| 1:00 | v4 note 2's page: switch Buy to Solana, connect Phantom; the buy panel names the wallet's USDC account; Buy from Solana, Phantom signs; Deliver to Stellar lights up within a minute; click it | "From Solana: the burn names the note and also the investor's own USDC account, because CCTP pays out on Solana to a token account, not to a wallet. The contract checks Circle's attesters' signatures itself, has the forwarder mint the USDC and records the units for that Solana wallet." |
| 1:25 | v3 note 1: the Base wallet's 5 units, its burn and `subscribe_cctp` on stellar.expert | "From Base it is the same message format; Base's finality makes it about 20 minutes." |
| 1:30 | Note 3: the margin call tag and the top-up in the runner's log, or the contract's margin-call test if XLM has not moved | "If XLM falls, anyone can make a margin call. The issuer, or anyone, tops it up within the grace period; otherwise anyone can declare the default and holders take the XLM." |
| 1:50 | Note 2 (EUR, Reflector FX) | "The underlying can come from any Reflector feed: this one is on the euro." |
| 2:00 | Note 5: cancelled, the refund claimed | "If the oracle never prices the start, the note cancels itself and everyone takes their money back. A check that goes without a price for a day unwinds the note: the issuer owes the principal, or it defaults." |
| 2:20 | v4 note 1: Claim to Solana (or its `claim_remote` and `receive_message` in the README) and the USDC landing in the Solana account | "Payouts are burned on Stellar and minted on the holder's chain in seconds: to the Base address, or to the USDC account the Solana investor named." |
| 2:30 | A v5 physical note that ended below its line: the delivery in the README (the Stellar holder's claim, and the Base buyer's tokens at the Stellar account it named) | "Below the line, physical notes deliver the token itself: the Stellar holder claims it into their own account; the Base buyer's tokens land at the Stellar account its purchase named." |
| 2:40 | The README's transaction table | "No owner, no upgrade, no pause: fixing, checking, margin calls and defaults are open to anyone. Testnet, unaudited; every step is on the explorer." |

## DoraHacks submission sheet

- **Project name:** notes.markets on Stellar
- **One line:** Structured notes issued, priced and paid by a Soroban contract, collateralised in XLM valued by
  Reflector, settled in cash or in the underlying's own token on Stellar, and open to investors on Base and Solana
  through Circle CCTP.
- **Track / theme:** connects Reflector price feeds and Circle CCTP.
- **Repository:** the GitHub repository (public at submission); entry = `git diff pre-stellar-hacks..HEAD`.
- **Contract (testnet):** `CDQG2L4XOFILIFCJG6PJE6B23PR2XADLN6TSTBFOFGOFIFTRQZN246U3` (v5: cash or physical
  settlement, investors on Stellar, Base and Solana); v4 `CAIIR3KICS2DPESJYX3Y465X6BUBPYBNSCKAISXI2Z3OUZR6ZHDY3XGV` and v3
  `CDXLJA56MDM7I2U366BJC3KI5QTGUUPXQCY5CIKWZKGKNVNSXSYFKFN3` still runs; every transaction hash in `stellar/README.md`.
- **How to run:** `stellar/README.md`, section "How to run" (`cargo test` in `stellar/`; the pages with
  `VITE_API_PROXY=https://notes.markets npx vite` in `app/`, then `/stellar`).
- **What is not done:** listed in `stellar/README.md`, "Limits, said plainly".
- **Demo video:** optional; script above.
- **Team:** notes.markets (Stratos Lab).
