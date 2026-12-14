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
