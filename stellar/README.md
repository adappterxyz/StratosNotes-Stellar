# notes.markets on Stellar

A structured note that lives on Stellar: issued, sold, priced and paid by one Soroban contract, with a price oracle
on Stellar deciding each payment and Circle's CCTP letting investors on another chain buy it and be paid there.
Testnet only. Not audited.

It connects two of this year's additions to Stellar: **Reflector's price feeds** (every check of the note reads
them, and they value the collateral all along) and **Circle CCTP** (subscriptions from Base and payouts back to
Base).

## What the note is

An autocallable note on a crypto asset, a currency or gold (any Reflector feed), paid in USDC and collateralised in
XLM.

1. **Issue.** The issuer sets the terms and locks XLM in the contract: enough to cover the whole book at the initial
   level (below).
2. **Subscribe.** Investors buy units for USDC until the book closes: from a Stellar account, or from Base.
3. **Start price.** At the close, anyone fixes the start price from the oracle. The issuer can then take the money
   raised. A note that sold nothing is cancelled and the XLM returned.
4. **Checks.** At each scheduled time anyone runs the check. At or above the coupon level the note owes a coupon; at
   or above the early-redemption level it also owes the principal and ends. The last check is maturity: principal in
   full at or above the protection barrier, in proportion to the fall below it.
5. **Payment.** The issuer funds what a check owes within the grace period, and holders claim it.
6. **Default.** If a payment is not funded in time, anyone declares the default. Holders then share the locked XLM
   and any proceeds the issuer left, unit for unit.

**The collateral is valued all along**, as the notes.markets engine does on its other chains. XLM is priced by
Reflector (its latest price, at most 15 minutes old) and counted after a haircut (80% in the demo notes) against the
principal of the units sold:

- at issue it must cover the whole book at the **initial** level (150% in the demo), and the issuer can take back
  (`withdraw_collateral`) only what is above that level, with no call open and no payment waiting;
- below the **maintenance** level (120%) anyone opens a **margin call** (`margin_call`; the strike and every check
  also open one by themselves). The issuer, or anyone, adds XLM (`top_up`) within the grace period, or the price
  recovers and anyone ends the call; otherwise anyone declares the default. While a call is open the issuer cannot
  take the proceeds.

**If the oracle stops.** A check that has gone `stall_after` seconds (a day in the demo) past its time without a
price lets anyone `unwind` the note: the issuer owes the principal of every unit within the grace period and gets
the XLM back when it pays; otherwise anyone declares the default. A start price that never comes cancels the note:
every holder claims back what they paid and the issuer gets the XLM.

Nobody has special rights. The contract has no owner and cannot be upgraded or paused; fixing, checking and
declaring a default are open to anyone, so a note does not depend on its issuer staying around.

## How the two pieces are used

**Reflector.** A check asks the oracle for the price *at the check's scheduled time* (`price(asset, timestamp)`), so
running a check late does not change its result. Reflector keeps about a day of history on testnet; past that the
contract takes the latest price only if it is from the scheduled time or later and under 15 minutes old. Otherwise
the check waits. Two of Reflector's testnet oracles are used: crypto (`CCYOZJCO…RN63`: BTC, ETH, XLM and others),
which also prices the collateral, and foreign exchange (`CCSSOHTB…5NV4W`: EUR, GBP, CHF, gold and others). Each note
names its own oracle and asset.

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
| `contracts/notes/src/test.rs`, `test_cctp.rs` | 34 tests, with stand-ins for the oracle and Circle's contracts |
| `scripts/issue.mjs` | issue a demonstration note (every term from the environment) |
| `scripts/runner.mjs` | the check runner: fixes, checks, margin calls, unwinds, defaults; optionally funds and tops up |
| `scripts/page-check.mjs` | drives the app page in headless Chromium against the live contract |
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
  -- --cctp "$(node -e "const d=require('./deployments/testnet.json');console.log(JSON.stringify({usdc:d.cash.contract,forwarder:d.cctp.forwarder,transmitter:d.cctp.transmitter,messenger:d.cctp.messenger,domain:27}))")"

export NOTES=<the id printed>  SOURCE=issuer
OPEN=600 node scripts/issue.mjs                             # book open 10 minutes, two checks 10 minutes apart
stellar contract invoke --id $NOTES --network testnet --source investor -- subscribe --id 1 --holder investor --units 3
node scripts/runner.mjs --loop --fund --top-up              # fixes, checks, funds payments, covers margin calls
stellar contract invoke --id $NOTES --network testnet --source investor -- claim --id 1 --holder investor
```

Leave `--fund` off and the runner declares the default once the grace period passes; the investor's `claim` then
pays XLM. Leave `--top-up` off and a margin call the price does not cure ends in a default. `ORACLE=fx UNDERLYING=EUR`
issues a note on the euro; `INITIAL`, `MAINTENANCE`, `HAIRCUT`, `STALL` set the collateral terms (see the script's
header). `node scripts/page-check.mjs` drives the page itself (it needs `npm install` at the repository root and
Playwright's Chromium). Buying from Base (`npm install` at the repository root first; `KEY_FILE` is a JSON file with a
`private_key` holding Base Sepolia USDC and a little ETH):

```sh
OPEN=3000 node scripts/issue.mjs                            # Circle's attestation of a Base burn takes about 20 minutes
EXTRA=0x00000001$(printf %s <stellar account for collateral> | xxd -p | tr -d '\n')     # note 1
KEY_FILE=key.json npx tsx scripts/cctp.ts send 0.5 $NOTES $EXTRA
npx tsx scripts/cctp.ts deliver <base tx>                   # waits for the attestation, then subscribe_cctp
```

## Live on testnet

The current contract is `CDXLJA56MDM7I2U366BJC3KI5QTGUUPXQCY5CIKWZKGKNVNSXSYFKFN3` (v3, deployed 15 December 2026 in
`466f1d79a5b39fb7ec06c96431f38cfe5edc7f6580a3d1e60079ccc38e8b9117`), with notes that stay live through January 2027
and a check runner (`runner.mjs --loop --fund --top-up`) carrying them:

| Note | What it shows | Issued in |
|---|---|---|
| 1 | BTC, 21 daily checks to 5 January 2027; 20 units bought on Stellar and 5 from Base | `a95634112b213eef4805fa4be8c19220490e38e880fc5299835f066691d73670` |
| 2 | the euro, from Reflector's foreign-exchange oracle; 14 daily checks | `4041a7eb59878a36ba1c0926eaadddf6344c54828be42a0ba3df5c33938b949a` |
| 3 | BTC, collateral set at exactly its coverage level: a fall in XLM opens a margin call, which the runner tops up | `5c01b3949f66b1ca2ce070e1e09acc94c092738cb7832238d798bd74fca42904` |
| 4, 5 | an asset the oracle never prices (XAG): the start price never comes and the note is cancelled, holders refunded | `dba125bf…`, `ef9e9d5c6381d851265491ff14589f5e69a507c5ad3d3d0b12fff53cb099b0ed` |
| 6, 7 | issued from the app page by the page test (below) | `dd4dbc0e1f91e5f1445e38b218c517aedccb49be3dcb3854d37807510c93c82e` (7) |

The purchase from Base into note 1: burn `0x220c16608ff59bea9c61a90058a8f0ed9c8cd3dc1b867daef4bb998b942bea53` on Base
Sepolia, delivered with `subscribe_cctp` in `4a36ff949ae19909d4cb93aeb793270cc1bb49bef1263946a862c2f8dc323be7` about
18 minutes later (5 units recorded for the Base address, collateral account named on Stellar).

**The app page, driven headless** (`scripts/page-check.mjs`, 15 December 2026, a throwaway account signing in place of
Freighter): issue note 7 from the form (`dd4dbc0e…c82e`), buy 2 units (`a7b23cd8…9efa`), add 5 XLM
(`ebcd0f34…9aa8`) and take 5 back as the issuer (`8ecd90f6…3b5d`), buy 1 unit of note 5 (`723d952e…7c287`), cancel
note 5 once its start price was overdue (`7328a867…c1c5`), claim the refund (`c0062c40…6ea0`), fix note 7's start
price (`c450c421…eb8c9`). Not driven from the page: buying or claiming from Base (it needs a real browser wallet;
the same calls ran from `cctp.ts`), a margin call (XLM did not fall during the run; the contract's tests cover it),
and the unwind of a live note (no Reflector feed stopped; tests cover it).

## Run on testnet (14 December 2026, contract v2)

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
- **The collateral is never sold.** It is valued and margin-called, but after a default holders receive the XLM
  itself, not cash. A margin call needs someone to run it (the runner does, every minute); nothing happens on its
  own on-chain.
- **No stocks.** No oracle on Stellar testnet that we found publishes stock prices, so the underlyings are crypto,
  currencies and gold. Reflector's testnet gold price did not move for over 12 hours on 15 December 2026.
- A purchase from Base arrives about 20 minutes after it is sent (Base's finality, then Circle's attestation). If
  the book has closed by then, the USDC buys nothing and is refundable to the sender on Base.
- **Only Base.** Investors on Solana (CCTP domain 5) are not supported yet. Coming in works the same way as from
  Base, but paying out does not: CCTP on Solana mints to a USDC token account, not to the wallet that burned, so the
  contract would need the investor to name that account when buying. Not built.
- The check runner is a script someone has to run. Nothing depends on *who* runs it, but nothing runs it for you.
- The app page's wallet actions on Stellar were driven by the page test with a stand-in signer, not with Freighter
  itself; its Base actions were not driven from the page.
