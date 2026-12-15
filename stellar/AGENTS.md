# Agent instructions

This is a Stellar smart-contract workspace (Soroban). Each contract is a workspace member under `contracts/<name>/`.

## Layout

- `Cargo.toml` — workspace root; contract crates inherit `soroban-sdk` from here
- `contracts/<name>/src/lib.rs` — contract implementation (`#![no_std]`)
- `contracts/<name>/src/test.rs` — host-side unit tests

## Build

From the workspace root:

```sh
stellar contract build
```

That compiles every `cdylib` member to WASM. Artifacts land in `target/wasm32v1-none/release/*.wasm`. Build one crate with `stellar contract build --package <name>`.

Do not substitute this with `cargo build --target wasm32v1-none`. `stellar contract build` applies the flags and metadata the network expects.

The `wasm32v1-none` Rust target must be installed (`rustup target add wasm32v1-none`). Rust 1.84 or newer is required for that target. Rust 1.82 and 1.83 cannot build contracts.

## Test

Host tests run with the normal Cargo test harness (not on-chain):

```sh
cargo test
```

A single crate: `cargo test -p <name>`.

## Deploy and invoke

On testnet, after a successful build:

```sh
stellar contract deploy \
  --wasm target/wasm32v1-none/release/<name>.wasm \
  --source-account <identity> \
  --network testnet \
  --alias <alias>

stellar contract invoke \
  --id <alias> \
  --network testnet \
  --source-account <identity> \
  -- count
```

The one contract here is `notes` (`contracts/notes`). Its constructor takes `--cctp`, Circle's contracts on the
network or nothing: see "How to run" in `README.md` for the whole sequence (deploy, issue, subscribe, run the checks,
claim) and `deployments/testnet.json` for the live ids. `stellar contract invoke --id <id> -- -h` lists its functions.

## Scripts

- `scripts/issue.mjs` issues a short demonstration note; `scripts/runner.mjs --loop [--fund]` carries notes through
  their checks. Both drive the Stellar CLI and take `NOTES` and `SOURCE` from the environment.
- `scripts/cctp.ts` (run with `npx tsx` after `npm install` at the repository root) buys from Base Sepolia and
  relays CCTP messages. It reads a Base key from `KEY_FILE`; never commit or print one.
- `scripts/solana.ts` does the same with Solana devnet (`send`, `deliver`, `receive`). It reads the Solana wallet
  from `SOLANA_KEY` (default `~/.config/solana/id.json`); never commit or print it.
- `NOTES` may list several contracts, comma-separated, for `runner.mjs`.

## Conventions

- Amounts are in the token's smallest unit: USDC and XLM have 7 decimals on Stellar, USDC has 6 in a CCTP message.
- A Solana holder is `Remote(5, <wallet's 32-byte key>)`; their payouts go to the USDC token account stored by
  `payout_to(5, wallet)`, never to the wallet key itself (CCTP on Solana mints only to token accounts).
- Reflector prices have 14 decimals and are recorded every 300 seconds; schedule checks on that grid.
- Errors are numbered in `Error` in `lib.rs`; a check that returns error 9 or 10 is waiting for the oracle.
- The contract has no owner on purpose. Do not add admin functions or an upgrade path.

## Further reading

- https://developers.stellar.org/docs/build/smart-contracts/overview
- https://github.com/stellar/soroban-examples
