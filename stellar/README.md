# notes.markets on Stellar

A structured note that lives on Stellar: issued, sold, priced and paid by one Soroban contract, with a price oracle
on Stellar deciding each payment and Circle's CCTP letting investors on another chain buy it and be paid there.
Testnet only. Not audited.

It connects two of this year's additions to Stellar: **Reflector's price feeds** (every check of the note reads
them) and **Circle CCTP** (subscriptions from Base and payouts back to Base).

## What the note is

An autocallable note on BTC, paid in USDC and collateralised in XLM.

1. **Issue.** The issuer sets the terms and locks XLM in the contract.
2. **Subscribe.** Investors buy units for USDC until the book closes: from a Stellar account, or from Base.
3. **Start price.** At the close, anyone fixes the start price from the oracle. The issuer can then take the money
   raised. A note that sold nothing is cancelled and the XLM returned.
4. **Checks.** At each scheduled time anyone runs the check. At or above the coupon level the note owes a coupon; at
   or above the early-redemption level it also owes the principal and ends. The last check is maturity: principal in
   full at or above the protection barrier, in proportion to the fall below it.
5. **Payment.** The issuer funds what a check owes within the grace period, and holders claim it.
6. **Default.** If a payment is not funded in time, anyone declares the default. Holders then share the locked XLM
   and any proceeds the issuer left, unit for unit.

Nobody has special rights. The contract has no owner and cannot be upgraded or paused; fixing, checking and
declaring a default are open to anyone, so a note does not depend on its issuer staying around.

## How the two pieces are used

**Reflector.** A check asks the oracle for the price *at the check's scheduled time* (`price(asset, timestamp)`), so
running a check late does not change its result. Reflector keeps about a day of history on testnet; past that the
contract takes the latest price only if it is from the scheduled time or later and under 15 minutes old. Otherwise
the check waits.

**CCTP, inbound.** An investor on Base burns USDC with Circle's forwarder on Stellar as mint recipient and a hook
naming this contract, the note's number and a Stellar account for collateral. After Circle attests the burn, anyone
calls `subscribe_cctp(message, attestation)`. The contract:

- checks the attesters' signatures itself (keccak-256 and secp256k1 recovery against the attesters Circle's
  MessageTransmitter has enabled, at its threshold), so it does not matter who delivers the message or whether
  someone already had the forwarder mint it;
- checks the message is for this network, this forwarder and this contract, and credits each message once;
- has the forwarder mint the USDC if it has not been minted, and checks the amount that arrived;
- records whole units for the address that burned, keyed by its chain. USDC that buys nothing (the change of a
  unit, a full or closed book, an unknown note) stays refundable to that address on its chain.

**CCTP, outbound.** `claim_remote` and `refund_remote` burn USDC here for the holder's own address on its chain;
anyone can then mint it there with Circle's attestation. Amounts below CCTP's 6 decimals are carried to the holder's
next claim. Collateral never crosses: after a default a remote holder's XLM goes to the Stellar account they named.

## Layout

| Path | What |
|---|---|
| `contracts/notes/src/lib.rs` | the note: terms, life cycle, claims, remote holders |
| `contracts/notes/src/cctp.rs` | reading and verifying a CCTP message; burning back |
| `contracts/notes/src/test.rs`, `test_cctp.rs` | 21 tests, with stand-ins for the oracle and Circle's contracts |
| `scripts/issue.mjs` | issue a short demonstration note |
| `scripts/runner.mjs` | the check runner: fixes, checks, declares defaults, optionally funds |
| `scripts/cctp.ts` | buy from Base Sepolia, deliver an attested burn, receive a payout on Base |
| `deployments/testnet.json` | contract ids on testnet |
| `../landing/public/stellar/index.html` | the app page: one static file, reads the contract live |

## How to run

Needs Rust with the `wasm32v1-none` target, the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (built and
tested with 30.0), and Node 20. No secrets or environment variables are needed to test or to read the live contract.

```sh
# 1. The tests (from stellar/)
cd stellar && cargo test

# 2. The app page against the live testnet contract (from the repository root)
npx serve landing/public        # then open http://localhost:3000/stellar/
```

The page lists every note on the contract. To act, connect [Freighter](https://www.freighter.app) set to Testnet
(fund it at [lab.stellar.org](https://lab.stellar.org/account/fund), add a USDC trustline and get test USDC from
[faucet.circle.com](https://faucet.circle.com)); to buy from Base, also a browser wallet with Base Sepolia USDC.

To run a whole note yourself, from issue to payout, with the CLI:

```sh
cd stellar
stellar keys generate issuer --network testnet --fund      # and one for an investor; each needs test USDC
stellar contract build
stellar contract deploy --wasm target/wasm32v1-none/release/notes.wasm --source issuer --network testnet \
  -- --cctp "$(node -e "const d=require('./deployments/testnet.json');console.log(JSON.stringify({usdc:d.cash,forwarder:d.cctp.forwarder,transmitter:d.cctp.transmitter,messenger:d.cctp.messenger,domain:27}))")"

export NOTES=<the id printed>  SOURCE=issuer
OPEN=600 node scripts/issue.mjs                             # book open 10 minutes, two checks 10 minutes apart
stellar contract invoke --id $NOTES --network testnet --source investor -- subscribe --id 1 --holder investor --units 3
node scripts/runner.mjs --loop --fund                       # fixes the start price, runs the checks, funds payments
stellar contract invoke --id $NOTES --network testnet --source investor -- claim --id 1 --holder investor
```

Leave `--fund` off and the runner declares the default once the grace period passes; the investor's `claim` then
pays XLM. Buying from Base (`npm install` at the repository root first; `KEY_FILE` is a JSON file with a
`private_key` holding Base Sepolia USDC and a little ETH):

```sh
OPEN=3000 node scripts/issue.mjs                            # Circle's attestation of a Base burn takes about 20 minutes
EXTRA=0x00000001$(printf %s <stellar account for collateral> | xxd -p | tr -d '\n')     # note 1
KEY_FILE=key.json npx tsx scripts/cctp.ts send 0.5 $NOTES $EXTRA
npx tsx scripts/cctp.ts deliver <base tx>                   # waits for the attestation, then subscribe_cctp
```

## Run on testnet (14 December 2026)

Contract `CCR3XBX6LWDII7XJBSFU2GPGKVDUGXZB6STIJASWBYFSGY7ATL6KK4UW` (deployed in
`c219a1f025d7a9fc1216678aa80efc4c7dd82ae6506744125bdc0cc8b70321b2`). Note 1 there: 0.1 USDC a unit, 100 XLM of
collateral, start price and two checks from Reflector, 8 units sold. It paid a coupon at the first check and was
redeemed at the second; every holder was paid.

| Step | Where | Transaction |
|---|---|---|
| A Base wallet pays 0.55 USDC for 5 units (CCTP burn) | Base Sepolia | `0xdc77ba8c32fc090a2005dc842fe7f912b43947a6eb34e0ca94660d4a0a36697c` |
| The contract checks Circle's attestation, mints and records the units (`subscribe_cctp`) | Stellar | `f476f13ddf0677a7b5a91b4623668ea6f0563bca0777691754ac857eee401f7f` |
| The 0.05 USDC paid over the price goes back (`refund_remote`) | Stellar | `44e0d450d7d8f1f884231ad7a29e33b6ddd2160189e04ca13da970dab5fb37c7` |
| The refund arrives | Base Sepolia | `0x3058cb0c653dd9138955cd125114f38801c720d96db4f880422d2318fa6af424` |
| The Stellar holder (3 units) claims 0.33 USDC (`claim`) | Stellar | `df13a5d155e4832cd83f3b2dffb02a885ca39fef4d19fa5a75275d73bac76429` |
| The Base holder's 0.55 USDC is burned for Base (`claim_remote`) | Stellar | `b1a1c22e2a61ed84ea03a24a2f3c976ddf7c9ec213164df580d5cc3801cdc3b0` |
| The payout arrives | Base Sepolia | `0x64f39e542a9e0abb0e5ff88877f8060453e08d5a3bf8204932407bb2aee27eca` |

A first version without CCTP, `CAH5I4RIFIXOIVECMUFLI5L3BZGX63JZPMSPO24YZVN36LOYIBXSRYGW`, ran one note to redemption
with Stellar holders only (claim `8669abd2fd1d36927082b5b66833082a6fc0e69dfa55eccd3fb57462275ce291`).

Money from Base took about 20 minutes to be attested; money from Stellar to Base took seconds.

## Limits, said plainly

- Testnet only, unaudited, one note type (an autocallable on one underlying).
- **The collateral is not revalued.** The contract locks a fixed amount of XLM; it does not check that amount
  against the money raised, ask for more when XLM falls, or sell it for holders. On the other notes.markets chains
  the engine does the first; here it does not yet.
- **The underlying is crypto.** No oracle on Stellar testnet that we found publishes stock prices, so the note is on
  BTC rather than on a stock.
- A purchase from Base arrives about 20 minutes after it is sent (Base's finality, then Circle's attestation). If
  the book has closed by then, the USDC buys nothing and is refundable to the sender on Base.
- A check waits while the oracle has no price for its time. If the oracle stopped for good, the note would stay
  live with the collateral locked: there is no exit for that case yet.
- The check runner is a script someone has to run. Nothing depends on *who* runs it, but nothing runs it for you.
- The app page's wallet actions were exercised through the CLI and scripts, which call the same contract functions;
  the page itself was tested for reading and layout only.
