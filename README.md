# notes.markets

> **Stellar Hacks: Full Orbit.** The entry is in [`stellar/`](stellar/README.md): the notes engine as a Soroban
> contract on Stellar testnet, collateralised in XLM that Reflector values all along (margin calls, top-ups, an exit
> when the oracle stops), with notes that wallets on Base and Solana buy and are paid from through Circle CCTP, and
> app pages at [`app/src/pages/Stellar*.tsx`](app/src/pages/StellarIssue.tsx) (at [notes.markets/stellar](https://notes.markets/stellar)). Contract
> `CDQG2L4XOFILIFCJG6PJE6B23PR2XADLN6TSTBFOFGOFIFTRQZN246U3` (v5, cash or physical settlement); the transactions of
> every run are in that README.
> Everything under `stellar/` and those pages was written from 14 December 2026; the rest of this repository is the
> earlier notes.markets work on other chains (tag `pre-stellar-hacks`), described below.

Structured notes on stocks, crypto, forex and commodities that anyone can issue and sell, collateralised by tokenized
stocks, with **Chainlink CRE** as the calculation and paying agent. Testnet only; the contracts are not audited.

A note lives on one **home chain**: issuance, subscriptions, its ERC-20 units, the escrow, coupons, redemption, default
and every CRE report happen there. The issuer raises the home chain's dollar against collateral valued by Chainlink
after a haircut, and funds each payment before it falls due; if a payment is missed, the note defaults on-chain and
holders are paid what they are owed from the collateral ([docs/NOTE-ECONOMICS.md](docs/NOTE-ECONOMICS.md)).

| Network | Role | Cash | Stock tokens |
|---|---|---|---|
| Robinhood Chain testnet (46630) | home chain | Paxos USDG | Robinhood's TSLA, AMZN, AMD, PLTR |
| Base Sepolia (84532) | home chain; hub for sales to Solana | Circle USDC | stand-ins for Coinbase's B20 tokens (TSLAc, AMZNc, NVDAc, AAPLc, MSFTc, METAc) |
| BNB Chain testnet (97) | home chain | a test USDT | stand-ins for Binance's bStocks (TSLAB, NVDAB, AAPLB, MSFTB, AMZNB, GOOGLB, METAB) |
| Solana devnet | collateral, and investors | Circle's devnet USDC | a test copy of TSLAx (xStocks) |

- **Collateral on any chain.** A stock token is pledged into the note on its own chain, or stays locked on another
  chain and is carried by **Chainlink CCIP** as a receipt: nothing is bridged and no wrapped token can be traded
  ([docs/CROSS-CHAIN.md](docs/CROSS-CHAIN.md), [docs/SOLANA.md](docs/SOLANA.md)).
- **Delivery in the stock.** Below the knock-in barrier a physically settled note delivers the stock token itself
  where its chain has one; everything else settles in cash.
- **Investors on another chain.** A Solana wallet buys a Base note with USDC and is paid on Solana, in cash or, after
  a default, in the collateral ([docs/HUB-AND-SPOKES.md](docs/HUB-AND-SPOKES.md)).
- **Prices.** Any of the 141 USD feeds in the Chainlink catalogue can be an underlying
  ([docs/UNDERLYINGS.md](docs/UNDERLYINGS.md)). Notes on Binance's stock tokens are priced by Atlas and written only
  when CoinMarketCap agrees ([docs/ATLAS-CMC.md](docs/ATLAS-CMC.md)).
- **Stand-ins.** Where a testnet has no stock token, notes.markets deploys a labelled test copy with the real token's
  symbol, decimals and multiplier, so moving to mainnet is a change of addresses
  ([docs/BASE-STOCKS.md](docs/BASE-STOCKS.md), [docs/BNB-CHAIN.md](docs/BNB-CHAIN.md)).

**What is deployed and what has run on each network: [docs/STATUS.md](docs/STATUS.md).** Where the collateral and the
investors of a note can be, as an interactive page: https://notes.markets/reach/

- Site: https://notes.markets · App: https://notes.markets/app · Deck: https://notes.markets/pitch
- Overview: [docs/OVERVIEW.md](docs/OVERVIEW.md) · Demo: [docs/DEMO.md](docs/DEMO.md) · Deploy: [docs/DEPLOY.md](docs/DEPLOY.md)
- Submissions: Base (https://github.com/adappterxyz/StratosNotes-Base) · BNB Hack Bangkok 2026, top 5
  (https://github.com/adappterxyz/StratosNotes-BNB)

| Path | What it is |
|---|---|
| `packages/core` | BPMN, compiler (EVM definition bytes), products and reference payoffs, templates, AI pipeline, keeper decisions |
| `packages/evm-engine` | `FlowEngine.sol`, `NotesLens.sol`, the cross-chain contracts (HomeGateway, RemoteVault, RemoteReceipt; `v3`: HomeGatewayV3 for Solana), the hub (`NoteHub`, `CcipTokenRoute`), the B20 stock stand-ins (`src/base-stocks`: B20StandIn, B20StockFaucet, B20MultiplierFeed), Foundry tests, deploy scripts (the retired test tokens and faucet stay only for local tests) |
| `packages/sdk` | chain adapter (viem), events and the read model |
| `cre/notes-keeper-evm` | the Chainlink CRE workflow: reports on every home chain, flushes each home gateway, checks every vault |
| `services/indexer`, `services/api` | Postgres read model and the REST/SSE API (`services/edge`: the same on D1 in the Worker) |
| `services/keeper-fallback` | the same keeper logic for chains without CRE (off by default) |
| `scripts/issuer-bot.ts` | the issuer's side, automated for demos and tests: funds payments as they fall due (or leaves one unfunded); pushes payouts only for notes that opt in (`PUSH=1` for all); withdraws and pushes cross-chain receipts. One instance per chain |
| `solana` | the Solana programs (`notes_vault`: collateral; `notes_access`: buying and claiming a Base note) and their scripts and bots |
| `scripts/hub.ts`, `scripts/demo` | the issuer's commands at the hub; scripted recordings of issuing and buying in the live app |
| `app`, `landing`, `web` | the app, the landing page, and the Cloudflare Worker that serves both |

```bash
npm install && npm run typecheck && npm test        # unit tests
npm run test:evm                                    # Foundry (fetch lib/ first: packages/evm-engine/README.md)
bash scripts/e2e-cre-evm.sh                         # CRE simulator + fallback keeper on a local Robinhood Chain testnet fork
REHEARSAL=1 HOME_CHAIN=base-sepolia ASSET_CHAIN=robinhood-testnet bash scripts/deploy-crosschain.sh   # a cross-chain pair on anvil forks
REHEARSAL=1 EXTEND_PAIR=1 bash scripts/deploy-base-stocks.sh             # the B20 stand-ins on an anvil fork of Base Sepolia
E2E=1 bash scripts/dev-local.sh                     # the whole stack locally, driven by a headless browser
```
