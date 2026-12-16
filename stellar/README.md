# notes.markets on Stellar

A structured note that lives on Stellar: issued, sold, priced and paid by one Soroban contract, with a price oracle
on Stellar deciding each payment and Circle's CCTP letting investors on Base and Solana buy it and be paid there.
Testnet only. Not audited.

It connects two of this year's additions to Stellar: **Reflector's price feeds** (every check of the note reads
them, and they value the collateral all along) and **Circle CCTP** (subscriptions from Base and Solana, payouts back
to each).

## What the note is

An autocallable note on a crypto asset, a currency or gold (any Reflector feed), paid in USDC and collateralised in
XLM.

1. **Issue.** The issuer sets the terms and locks XLM in the contract: enough to cover the whole book at the initial
   level (below).
2. **Subscribe.** Investors buy units for USDC until the book closes: from a Stellar account, from Base or from
   Solana.
3. **Start price.** At the close, anyone fixes the start price from the oracle. The issuer can then take the money
   raised. A note that sold nothing is cancelled and the XLM returned.
4. **Checks.** At each scheduled time anyone runs the check. At or above the coupon level the note owes a coupon; at
   or above the early-redemption level it also owes the principal and ends. The last check is maturity: principal in
   full at or above the protection barrier, in proportion to the fall below it, or, for a physically settled note,
   the underlying's own token on Stellar instead (below).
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

### Physical settlement: the asset itself (v5)

Below the money-back line at maturity a note pays either the cut principal in USDC (**cash**, as above) or **the
underlying's own token on Stellar** (**physical**, `terms.delivery` set to that token's contract), as the
notes.markets engine does on its other chains (`settlement: 'physical'`):

- **How much.** Per unit, what the principal bought at the start price: `unit_price / strike` of the token
  (in the token's units: `unit_price x 10^oracle_decimals x 10^token_decimals / 10^cash_decimals / strike`, rounded
  down). At the final price it is worth `unit_price x final / strike`, what the cash note would pay. Coupons, and the
  principal at or above the line, stay in USDC.
- **Who receives it, and where.** Every holder, however they bought:
  - a holder on **Stellar** (bought with USDC there) gets it in their own account when they `claim`, with their
    coupons; this is the main path;
  - a holder who bought from **Base or Solana** gets it on Stellar, at the account their purchase named (the hook of
    every CCTP purchase must name a Stellar account, the one that also receives collateral after a default), when
    anyone runs `claim_remote`. The token stays on Stellar: CCTP carries only USDC. Since every purchase names that
    account, there is no case where a remote holder's delivery has nowhere to go.
- **The reserve.** The issuer, or anyone, deposits the token into the note (`deposit_reserve`) before the end.
  `delivery_need` says what delivery would take once the start price is fixed. The final payment counts as made
  only with the USDC due *and* the tokens due: from the reserve first, the rest from whoever calls `fund`. Not
  funded within the grace period, the note defaults as for missed cash, and the holders share the XLM, the
  proceeds left *and* the reserve, unit for unit. When the note ends otherwise, what is left of the reserve goes back
  to the issuer in the same transaction; it cannot be taken back during the note's life.
- **Which token.** At issue the contract checks that the delivery token is the underlying's: its asset code is the
  underlying's symbol (`symbol()` of a classic asset's contract), XLM's own contract (`native`) for XLM, or Circle's
  stablecoin for its currency (`EURC` for EUR). The page offers only the tokens below.
- **Trustlines.** A Stellar account holds a classic asset only with a trustline. A holder of a note that delivers
  anything but XLM adds one (the note page has the button) before claiming; a claim that carries tokens fails without
  it, coupons included, until it is added. A remote holder's named account needs it too.

| Underlying | Delivered as, on Stellar testnet | Contract | Source |
|---|---|---|---|
| XLM | native XLM | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | `stellar contract id asset --asset native`; `symbol()` answers `native`, 7 decimals |
| EUR | Circle's EURC, `EURC:GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO` | `CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ` | [Circle's EURC addresses](https://developers.circle.com/stablecoins/eurc-contract-addresses) (Stellar testnet); `symbol()` answers `EURC`, 7 decimals, checked 15 December 2026 |
| BTC, ETH, SOL, XRP, GBP, CHF, XAU | **notes.markets test stand-ins**: classic assets with the same code, issued by `GANFHNZ6AGYR7YPLQGMENV3DRG5IQGUH6QON3AHPM6R2LU6FHSBE4FOA` (CLI identity `sn-standin`), 7 decimals, worth nothing | `deployments/testnet.json` `delivery.tokens` | deployed 15 December 2026 with `stellar contract asset deploy`, like the Base and BNB Chain stand-ins of the main repository |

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

**CCTP from Solana.** The same, with one more field. CCTP on Solana mints to a USDC *token account*, not to the
wallet that burned, and the contract cannot work out a wallet's associated token account itself (that needs the
ed25519 off-curve check of a program address). So the investor names it: the hook carries 32 more bytes after the
Stellar account, the token account payouts are minted to. The page and `scripts/solana.ts` name the wallet's own
associated USDC account. The contract stores it per holder (`payout_to(5, wallet)`); a later burn that names
another, or `set_payout` with the wallet's ed25519 signature over a readable message, changes it.

*A Solana burn that names no account buys nothing.* Its USDC is credited (each message once, as usual) but held
for the wallet, and it can only be refunded once an account is known, by a later burn or by `set_payout`. That is
the safer of the two choices: refusing the message outright would not stop anyone from having Circle's forwarder
mint the USDC to the contract anyway, and it would then be held with no record of whose it is. Holders on other
chains may leave the field out (hooks from Base are unchanged) and are always paid to their own address.

**CCTP, outbound.** `claim_remote` and `refund_remote` burn USDC here for the holder's own address on its chain, or,
for Solana, for the USDC account they named; anyone can then mint it there with Circle's attestation. Amounts below CCTP's 6 decimals are carried to the holder's
next claim. Collateral never crosses: after a default a remote holder's XLM goes to the Stellar account they named.

### What was checked about CCTP on Solana, and where

Checked on 15 December 2026 in Circle's source, [`circlefin/solana-cctp-contracts`](https://github.com/circlefin/solana-cctp-contracts)
(`programs/v2`, `examples/v2`), and on Solana devnet itself:

| Fact | Source |
|---|---|
| CCTP V2 programs: MessageTransmitterV2 `CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC`, TokenMessengerMinterV2 `CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe` | `declare_id!` in each program's `lib.rs`; both executable on devnet |
| `deposit_for_burn_with_hook` exists: the accounts of `deposit_for_burn`, parameters plus `hook_data` (must not be empty) | `token_messenger_v2/instructions/deposit_for_burn_with_hook.rs`; discriminator from `examples/target/idl` |
| A Solana burn's `messageSender` is the **owner wallet** (the signer that owns the burned token account), not the token account | `deposit_for_burn.rs`: `BurnMessage::format_message(…, &ctx.accounts.owner.key(), …)`; confirmed live: the sender in our devnet burn's message is `EqefR6…kCSF`'s key |
| On receipt, USDC is minted to the burn's `mint_recipient`, which must be a USDC token account (`recipient_token_account.mint == local_token.mint`) | `handle_receive_finalized_message.rs` |
| `receive_message` accounts: payer (signer, pays), caller (signer; must match a non-zero destination caller), `message_transmitter_authority` PDA of the receiver, the transmitter state, a **used-nonce account created and paid for by the payer** (seed: the message's 32-byte nonce), the receiver program, the system program, the event authority; then the minter's accounts: token messenger, remote token messenger, token minter, local token, token pair (seed: source domain as text and the burn token), the fee recipient's USDC account, the recipient's token account, custody, the token program, its event authority and program id | `message-transmitter-v2/src/instructions/receive_message.rs`, `HandleReceiveMessageContext`, `examples/v2/solana.ts` |
| Solana devnet knows Stellar (remote token messenger for domain 27) and Stellar testnet knows Solana devnet (`get_remote_token_messenger(5)` is TokenMessengerMinterV2; `get_local_token(5, devnet USDC)` is Stellar's USDC) | read on both chains |
| Circle attested a finalized devnet burn in about 25 seconds | our run, below |

## Layout

| Path | What |
|---|---|
| `contracts/notes/src/lib.rs` | the note: terms, life cycle, claims, remote holders |
| `contracts/notes/src/cctp.rs` | reading and verifying a CCTP message; burning back |
| `contracts/notes/src/test.rs`, `test_cctp.rs` | 39 tests, with stand-ins for the oracle and Circle's contracts |
| `scripts/issue.mjs` | issue a demonstration note (every term from the environment) |
| `scripts/runner.mjs` | the check runner: fixes, checks, margin calls, unwinds, defaults; optionally funds and tops up |
| `scripts/page-check.mjs` | drives the app's Stellar pages in headless Chromium against the live contract: the five issue steps, a purchase, collateral |
| `scripts/ui-shots.mjs` | screenshots of the five Stellar issue steps beside the main issue flow's, the notes list and a note page |
| `scripts/page-check-solana.mjs` | drove the earlier one-file page's Solana flow (buy, deliver, claim to Solana); not yet ported to the app pages |
| `scripts/cctp.ts` | buy from Base Sepolia, deliver an attested burn, receive a payout on Base |
| `scripts/solana.ts` | buy from Solana devnet, deliver an attested burn, receive a payout on Solana |
| `deployments/testnet.json` | contract ids on testnet |
| `../app/src/pages/StellarIssue.tsx` | issuing on Stellar: the app's five steps (Basics, Terms, Schedule, Collateral, Review & issue) |
| `../app/src/pages/Stellar.tsx`, `StellarNote.tsx` | the notes on the contract, and one note: buy from Stellar, Base or Solana, claims, collateral, the schedule |
| `../app/src/stellar/` | reading and writing the contract, CCTP to Base and Solana, the terms and their mapping to the app's products |
| `../web/worker.ts` | serves the app's Stellar pages at notes.markets/stellar; `/app/stellar` and the old page's `?note=N` links redirect there |

## How to run

Needs Rust with the `wasm32v1-none` target, the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (built and
tested with 30.0), and Node 20. No secrets or environment variables are needed to test or to read the live contract.

```sh
# 1. The tests (from stellar/)
cd stellar && cargo test

# 2. The app's Stellar pages against the live testnet contract (from the repository root, after npm install)
cd app && VITE_API_PROXY=https://notes.markets npx vite --port 5190   # then open http://localhost:5190/stellar
```

`/stellar` lists every note on the contract (`?contract=` the v3 id shows the earlier one), `/stellar/issue` issues one
in the same five steps as the app's other networks, `/stellar/note/<id>` is one note. The Stellar SDK and the wallet's
API load from a CDN when a page first needs them: the app gains no dependencies. To act, connect [Varial](https://varialwallet.com) (formerly Freighter) set to Testnet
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
header). `node scripts/page-check.mjs` drives the app's pages (it needs `npm install` at the repository root and
Playwright's Chromium; it starts the app's dev server itself unless `APP` names one). Buying from Base (`npm install` at the repository root first; `KEY_FILE` is a JSON file with a
`private_key` holding Base Sepolia USDC and a little ETH):

```sh
OPEN=3000 node scripts/issue.mjs                            # Circle's attestation of a Base burn takes about 20 minutes
EXTRA=0x00000001$(printf %s <stellar account for collateral> | xxd -p | tr -d '\n')     # note 1
KEY_FILE=key.json npx tsx scripts/cctp.ts send 0.5 $NOTES $EXTRA
npx tsx scripts/cctp.ts deliver <base tx>                   # waits for the attestation, then subscribe_cctp
```

From Solana devnet (`SOLANA_KEY`, default `~/.config/solana/id.json`, a wallet with devnet SOL and USDC from
[faucet.circle.com](https://faucet.circle.com); the key is read, never printed):

```sh
npx tsx scripts/solana.ts balance                          # the wallet, its USDC accounts, the one payouts go to
npx tsx scripts/solana.ts send 0.3 1 <stellar account for collateral>     # 0.3 USDC for note 1
npx tsx scripts/solana.ts deliver <solana tx>              # attested in under a minute, then subscribe_cctp
stellar contract invoke --id $NOTES --network testnet --source issuer -- claim_remote --id 1 --domain 5 --holder <wallet hex>
npx tsx scripts/solana.ts receive <stellar tx>             # creates the USDC account if missing, then receive_message
npx tsx scripts/solana.ts set-payout [account]             # re-point payouts, signed by the wallet (set_payout)
```

## Live on testnet

The current contract is `CDQG2L4XOFILIFCJG6PJE6B23PR2XADLN6TSTBFOFGOFIFTRQZN246U3` (v5: v4 plus physical
settlement, deployed 15 December 2026 in `65a603fe93ce28a8444ff9bc67a63983b9c86e16dc4969a6224a52ea0e64d6b8`). The check
runner (pm2 `sn-stellar-runner`: `runner.mjs --loop --fund --top-up`, `NOTES` listing v3, v4 and v5) carries the notes
of all three, and with `--fund` keeps each physical note's delivery reserve at what delivery would take.

| v5 note | What it shows | Issued in |
|---|---|---|
| 1 | BTC, physical, money-back line at 100%, one check: bought on Stellar (2 units) and from Base (5 units); ended below the line and delivered BTC to both | `f654dc9f6832c9f321426b63d7ff6d05954a970045a035dde6469386061706db` |
| 2–5 | ETH, SOL, XRP and XLM, the same terms, 2 units each bought on Stellar; all four ended below the line and delivered | `bfc1cf1c0e4c5941137d500c547391a7f001c0731f893529cd2c616e533f7942`, `55952956142d2e89938ce709438adbbb139c13078a9c1df8bf75943a8ca6266c`, `98595e456b11c5492b69000b8f5bdc0d4acbfdfaea34267a3e0d81e4f571a0ca`, `e0fa69f51046e75be72b6e3cee93ed9522d412dcf13709d8b65e555fdc5fadf4` |
| 6 | BTC, physical, issued from the app page by a throwaway account (page-check.mjs): ended above the line, so it paid in USDC and its whole reserve went back to the issuer | `27c8be8bf826f67f6341368180e883cabfa1c043df36b3dd5cc04ed3bb36aaba` |
| 7 | BTC, physical, book open until 29 December 2026 23:05 UTC, two daily checks: the demo note | `8766b2a9e73a8f82f6af69b6ceebfa502aeadf1609be627a102f4613175cab9d` |

**Physical delivery, live (v5 notes 1 to 5, 15 December 2026).** To make an ending below the line likely within the
hour, five notes on five underlyings were issued with the money-back line at 100% of the start price and one check
ten minutes after it; all five ended a little below (99.81% to 99.93%), so each delivered its token instead of
principal. The runner deposited each reserve after the start price (exactly what delivery takes) and funded the
final payment from it.

| Step | Where | Transaction |
|---|---|---|
| Note 1: 0.5 USDC burned on Base for 5 units, naming the Stellar account `GB22KHFIGGHXNPRUGDISJDXX6G2ERDY5ODYIIYZXXEXGUJ5K6CFAH6DI` | Base Sepolia | `0x644952a1e2c0ea4e5c131939d3a7eb8e71aae6332fd8fea20104588ee46ea0dc` |
| The burn delivered: 5 units for the Base address (`subscribe_cctp`) | Stellar | `daf36aad710a73a47b311fadf397154f75a27a920064b2dd45f5758220a062cc` |
| Note 1: 2 units bought on Stellar by `sn-investor` (notes 2 to 5 alike: `6ee428a7…1af0`, `5aff53a3…05a3`, `b5ec2a3f…3b48`, `a7d2604e…8ee6`) | Stellar | `9019bf99dc02ff9b467402353e1d0ad7f23c2e1a88598a6f78b60e140e6060fc` |
| Delivery reserves deposited after the start price (notes 1 to 5) | Stellar | `9b717b87068dc4edf97f77e20d9e984c46b5e3b308ec878958f00a0754734a09`, `bfd6ab68a807eff69a014c4442516877a1617b12ea673461a9f197ee96dcb66e`, `8d753fb7e461bd1f2f777b153f6970b5fe628e754eec956907b305cc039ef5dd`, `a277f7f90176f8593dbfd1f7a0cae1c0dbcf7938b1b6cbfaf136e1165ba8d118`, `0e546ffd19e249c6c7fc97509ce15e0f2a003bc714c407efa495254ecfc86c56` |
| Final payments funded: no USDC due, the tokens from the reserves (notes 1 to 5) | Stellar | `7706caf587df1fa54a5c7c3446bdeef09d91b26a28623e35c4f5684942476b21`, `a130caa407cf3a937d3ca52dee28c532221ce8d3de475525f726863b81f338d1`, `2e5a605c0edbad558facf32ac05aac63d9f6c5b65a8acf8d1053e9fec0a212c2`, `47e1daa3994fc35a8de64977a14aca725582d618681888a19621a274d7e3f2f8`, `641818fe10aec4f3f7073c5e11d6d741c9040fe9036cadf773d3c5bdd2b5c8eb` |
| **The Stellar holder claims into its own account**: 44 stroops of BTC, 1,456 of ETH, 35,904 of SOL, 2,698,648 of XRP, 16,903,608 of XLM (notes 1 to 5) | Stellar | `e40cba17ba5eb99bd60e4000d984e704d11c86b2a1e763f15b32824fb2721eed`, `ecd5b0a1ad4d9b78f503248eb36b3fbca94f6e21406a4a81bebf48f8836cf79f`, `b444bebe40c6b195079527e976c5452eb15e77af2ad78720f0ec1fcfa8f1a18b`, `5de5aa7a3d5bbc5a13f040447606ad6cd3ff137f625478850f287d497b73df1d`, `2dedfdee39402e780ef16166c894f86362b4e02ea9b561b30e8e4529c8372a4a` |
| **The Base holder's 110 stroops of BTC go to the Stellar account it named** (`claim_remote`; no USDC to burn) | Stellar | `0f582ec2238f90fbe848f11a9e5aad9ef5e594cacc482c52e7cec68adf03808f` |

**From the app page (v5 note 6, page-check.mjs).** A throwaway account, signing in place of Freighter, chose "The
asset itself" on Basics and issued the note (`27c8be8b…aaba`), bought 2 units (`7e9d6699…81f2`), added the BTC
trustline from the note page (`89f6f3c7…0f50`) and 0.0005 BTC to the reserve (`8cf44b56…126f`). The note ended above
its 60% line: the runner funded it in USDC (`3a3bb985…0ca3`) and the reserve went back to the issuer.

The v4 contract `CAIIR3KICS2DPESJYX3Y465X6BUBPYBNSCKAISXI2Z3OUZR6ZHDY3XGV` (v3 plus investors on Solana,
deployed 15 December 2026 in `95c2a801c4bc138ddeb20ae03ca4641a913b76de727e940f6b6098b4b9f1c87b`) keeps running:

| v4 note | What it shows | Issued in |
|---|---|---|
| 1 | BTC, book open 20 minutes, two checks 10 minutes apart: the whole round trip with Solana, below | `392023ac925113de08c44d4efef37bd12316d52b2c02c01c981cf8781151c70c` |
| 2 | BTC, book open until 29 December 2026 23:00 UTC: the demo note, open to Stellar, Base and Solana | `d25f052547a30e08e2cca5154f6db631cff25cdc06509e164f3e14bda2adaef2` |

**From Solana and back (v4 note 1, 15 December 2026).** The devnet wallet `EqefR6GMNddodeUbRhrZ72fAKDDbUcrbR1VJTNQrkCSF`
bought 3 units, was paid a coupon at the first check and principal plus coupon at the second, which redeemed the note.
Its associated USDC account is `DaN8WLuhyAXg6QvsxCyKQgx3PdKa97RQRT9RgQaEK6WE`.

| Step | Where | Transaction |
|---|---|---|
| Note 1 issued (book open 20 minutes) | Stellar | `392023ac925113de08c44d4efef37bd12316d52b2c02c01c981cf8781151c70c` |
| 0.3 USDC burned for 3 units (`deposit_for_burn_with_hook`) | Solana devnet | `4g777KMU7c81yLQ1ahBT9FTuV6CssH4y3WUZoAGVV8xjTktcMfQqw9MB54fJ9LvEmiqRAyKE7hSwSmBB2w2GBaZ9` |
| Attested by Circle in 25 s; `subscribe_cctp` records 3 units for the wallet | Stellar | `9bcca94082d71f3f2635cdaa466142d217a22d35aec62e0d336e1f48c33e3e79` |
| The runner fixes the strike, runs check 1, funds the 0.05 USDC a unit coupon | Stellar | `74bcfc5e…5e68`, `364b3ea9…3072`, `278331df1e942ad67d66231e9dff93bb47e5ca24c83a7a30df8afef680a7ac8c` |
| The coupon, 0.15 USDC, burned for the account the hook named (`claim_remote`) | Stellar | `c817148a7fd46f6872818941956a977c356045d2986e0a01e032eb8a68e352fe` |
| **Lost:** that account could never exist (see below); the coupon cannot be minted | — | — |
| The wallet re-points its payouts to `DaN8…K6WE` with its ed25519 signature (`set_payout`) | Stellar | `7e2f3f408be6996b22c8015594c31675bccb73844b91f0bae4b6ae546e1147a4` |
| The runner runs check 2 (maturity) and funds 0.15 USDC a unit | Stellar | `044da1894691be3f802a007c57a2151e6937daf2b829585792bd52534c86bef1`, `91dc7a549a95840af6fa9521442719e54793d6de2396b9451e6e0a52c263b124` |
| Claimed from the page: 0.45 USDC burned for `DaN8…K6WE` (`claim_remote`) | Stellar | `34d6942b106504ab51b18888283aece27c831b44ab5e681ebec1619ccc4c2267` |
| Minted on Solana with `receive_message`: the account went from 24.55 to 25.00 USDC | Solana devnet | `5fHbFgzK7vNLz9pRQMVBV5qCyuTPnstMYaQQ8CNEy4hbG3CQ1upqE87rbXqxe8cMZ9K7ZRsRUaRwPenAM789yEvC` |

*What went wrong, and what it showed.* The first two burns named `3HqJuXLy…NXXH` as the payout account. That address
had been derived with a mistyped associated-token program id, so no token account can ever be made there, and the
first coupon burned for it is lost (0.15 testnet USDC). Nothing in the contract could have caught it: it cannot
tell a real token account from any other 32 bytes. Two things came of it. The scripts and the page now create the
payout account in the same transaction as the burn, so a wrong account makes the burn fail before any USDC moves.
And the recovery the contract was built with worked live: the wallet signed for its real account with `set_payout`,
and the maturity payment arrived there.

A second purchase with the corrected script, into note 2: burn
`2ZTFFW6iMzy8PXot8TqEBkaaGY5kPYXH4sZ7tTvZHWFwbyXAgZ4e4kd6utrhkLZHnSFDmmG5mbhidyTGzGHkEgt2` (creating or confirming
the payout account first), delivered in `66169f9132b8f0c50c0ffd10ba94f24a86025d82fa81b317bfb155b111791dfe`.

**The app page's Solana flow, driven headless** (`scripts/page-check-solana.mjs`, the devnet wallet's key signing in
Node what the page built, a throwaway Stellar account in place of Freighter). Second run, after the fix: the page
showed `DaN8…K6WE` as where payouts go; the buy panel of note 2 named it; 1 unit bought from Solana (burn with the
payout account created first, `3BDMVFsDHqmA2J5gmqnUyJLFcvgR1EtDZntzW5dmgSsscjSG4XJqBcwqN1DrLcEMcWvQ8dawd4mrMzj2wMCLbRnT`),
delivered from the page 41 seconds later (`999b29dbd6179ba82bdfc70bb85bd2cdf0497705c194b9dca91653ffd5822842`), 3
units shown for the wallet; then Claim to Solana on note 1, the two transactions at the end of the table above. The
first run (before the fix) bought 1 unit of note 2 the same way (`3reeHtDQ…T6ku`, delivered in `aba30636…e580`).
Not driven from the page: `set_payout` (the page always names the wallet's own account; the CLI signed it), and
Phantom or Solflare themselves.

The earlier contract, v3 `CDXLJA56MDM7I2U366BJC3KI5QTGUUPXQCY5CIKWZKGKNVNSXSYFKFN3` (deployed in
`466f1d79a5b39fb7ec06c96431f38cfe5edc7f6580a3d1e60079ccc38e8b9117`), keeps its notes live through January 2027 (the
page reads it from the link at its foot):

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

**The app's Stellar pages, driven headless** (`scripts/page-check.mjs`, 15 December 2026, contract v4, a throwaway
account `GB2P4TKL…T4FY` signing in place of Freighter): the five issue steps walked with the pages' own buttons and note
3 issued from Review & issue (`2089fd19b89cd276203a4e077ab7724592456ba711d79402c8931207f161cb5a`), 2 units bought on its
note page (`ea1ad5d14aca2615203a01135a09d58494e3c39f67adc853a5bd15084611c0ca`), 5 XLM added
(`667421a17d7e9d5e3a98b28a7f51f8b488ff8090e9b06ee1b2b22ca300f969ca`) and taken back as the issuer
(`42d3a0ecb5675423d9a4065e36bf39867345f34e4d25a1fa9c6df7aa5626a75a`), the start price fixed once the book closed
(`3fd32cbf50b66b4354b53cfbfdc916a4a52f691ff703874b786005d4649cfb4c`). Not driven from these pages yet: buying or
claiming from Base or Solana, margin calls, unwinds (the earlier one-file page drove the Solana flow; `cctp.ts` and
`solana.ts` run the same calls).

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
- **Physical settlement delivers stand-ins** for every underlying but XLM and EUR: notes.markets' own test tokens
  with the real code, worth nothing. The contract checks the delivery token's asset code, not its issuer: anyone can
  issue an asset called `BTC`, so which issuer's token a note delivers is part of its terms (the page shows it). A
  holder needs a trustline for it to claim.
- **The collateral is never sold.** It is valued and margin-called, but after a default holders receive the XLM
  itself, not cash. A margin call needs someone to run it (the runner does, every minute); nothing happens on its
  own on-chain.
- **No stocks.** No oracle on Stellar testnet that we found publishes stock prices, so the underlyings are crypto,
  currencies and gold. Reflector's testnet gold price did not move for over 12 hours on 15 December 2026.
- A purchase from Base arrives about 20 minutes after it is sent (Base's finality, then Circle's attestation). If
  the book has closed by then, the USDC buys nothing and is refundable to the sender on Base.
- **Base and Solana only.** Other CCTP chains would work like Base (their addresses are paid directly) but were
  not tried.
- **Solana payouts go to the account named.** If the investor closes that token account, a payout burned for it
  cannot be minted until someone recreates it; `solana.ts receive` and the page recreate it when it is the wallet's
  associated account, which is the only kind they name. The contract cannot check that 32 bytes are a real USDC
  account: a payout burned for an account that cannot exist is lost (it happened once on testnet, above). The page
  and scripts guard against it by creating the account in the burn's own transaction; `set_payout` re-points later
  payouts. A wallet that is a program address (a burn made by another program) has no key to sign
  `set_payout` with, so it must name its account in the burn.
- Whoever delivers a payout on Solana pays the fee and the rent of Circle's used-nonce account (and of the USDC
  account, if it had to be created).
- The check runner is a script someone has to run. Nothing depends on *who* runs it, but nothing runs it for you.
- The app page's wallet actions on Stellar and Solana were driven by the page tests with stand-in signers (for
  Solana, the real devnet wallet's key signing in Node what the page built), not with Freighter, Phantom or Solflare
  themselves; its Base actions were not driven from the page.
