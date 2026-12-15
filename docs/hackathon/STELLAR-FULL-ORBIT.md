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
`landing/public/stellar/` (the app page). It connects Reflector's price feeds with Circle CCTP: a note on Stellar
that investors on Base can buy and be paid from.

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

Recorded against the live testnet contract `CDXLJA56MDM7I2U366BJC3KI5QTGUUPXQCY5CIKWZKGKNVNSXSYFKFN3` with the app page
(`landing/public/stellar/`, served locally or at its hosted address), Freighter on Testnet and a Base Sepolia wallet.

| Time | On screen | Said |
|---|---|---|
| 0:00 | The page header and note 1 | "A structured note that lives on Stellar: one Soroban contract issues it, sells it for USDC, prices it with Reflector and pays it. Investors on Base buy it and are paid on Base through Circle's CCTP." |
| 0:15 | The issue form, underlying BTC, then the XLM line under it | "An issuer sets the terms. The XLM it locks is valued with Reflector's XLM price after a haircut: the page fills in how much covers the whole book at 150%." |
| 0:35 | Click Issue, Freighter signs, the new note appears with its cover bar | "The contract refuses a note whose collateral does not cover the book. Here it is: open, with its cover against the principal and the 120% line where a margin call starts." |
| 0:55 | Buy 2 units with Stellar USDC | "Anyone buys units for USDC on Stellar." |
| 1:05 | Note 1: the Base wallet's 5 units, then the Base burn and the `subscribe_cctp` transaction on stellar.expert | "This wallet on Base bought 5 units. It burned USDC on Base with a hook naming the note; the contract checked Circle's attesters' signatures itself, had the forwarder mint the USDC and recorded the units for that Base address." |
| 1:30 | Note 3: the margin call tag and the top-up in the runner's log, or the contract's margin-call test if XLM has not moved | "If XLM falls, anyone can make a margin call. The issuer, or anyone, tops it up within the grace period; otherwise anyone can declare the default and holders take the XLM." |
| 1:50 | Note 2 (EUR, Reflector FX) | "The underlying can come from any Reflector feed: this one is on the euro." |
| 2:00 | Note 5: cancelled, the refund claimed | "If the oracle never prices the start, the note cancels itself and everyone takes their money back. A check that goes without a price for a day unwinds the note: the issuer owes the principal, or it defaults." |
| 2:20 | A claim to Base: `claim_remote` burned on Stellar, minted on Base | "Payouts to a Base holder are burned on Stellar for their own address and minted on Base: seconds, not minutes." |
| 2:40 | The README's transaction table | "No owner, no upgrade, no pause: fixing, checking, margin calls and defaults are open to anyone. Testnet, unaudited; every step is on the explorer." |

## DoraHacks submission sheet

- **Project name:** notes.markets on Stellar
- **One line:** Structured notes issued, priced and paid by a Soroban contract, collateralised in XLM valued by
  Reflector, and open to investors on Base through Circle CCTP.
- **Track / theme:** connects Reflector price feeds and Circle CCTP.
- **Repository:** the GitHub repository (public at submission); entry = `git diff pre-stellar-hacks..HEAD`.
- **Contract (testnet):** `CDXLJA56MDM7I2U366BJC3KI5QTGUUPXQCY5CIKWZKGKNVNSXSYFKFN3`; earlier versions and every
  transaction hash in `stellar/README.md`.
- **How to run:** `stellar/README.md`, section "How to run" (`cargo test` in `stellar/`; the page with
  `npx serve landing/public`).
- **What is not done:** listed in `stellar/README.md`, "Limits, said plainly".
- **Demo video:** optional; script above.
- **Team:** notes.markets (Stratos Lab).
