# API notes (what was verified, and what was not)

Researched on 2026-12-08/09. Shell network access is blocked in the build sandbox, so NO endpoint below was
called live. "Docs" = read from the vendor documentation; "memory" = recalled, not re-checked.
The first live run is the real test: watch `/status` in Telegram and `wrangler tail` for HTTP errors.

## Cloudflare (docs)
| Limit | Free | Paid ($5/mo) |
|---|---|---|
| CPU time per invocation (HTTP and cron) | 10 ms | 30 s default, up to 5 min |
| Subrequests per invocation (external fetch) | 50 | 10,000 (up to 10M) |
| D1 queries per invocation | 50 (`db.batch()` counts as ONE) | 1,000 |
| Cron Triggers per account | 5 | 1,000 |
| Cron wall time | 15 min | 15 min |
| D1 bound parameters per query | 100 | 100 |
| D1 database size | 500 MB | 10 GB |

The code counts both budgets (`SUBREQUEST_LIMIT`, `D1_QUERY_LIMIT` in wrangler.toml, defaults are free-plan safe).
The 10 ms CPU limit on Free is the real risk: JSON parsing of API responses can exceed it. If the logs show
"exceeded CPU", switch to Workers Paid and raise both limits (e.g. 900 / 900).

## Mobula (docs) - wallet discovery
- Base `https://api.mobula.io/api/2`, header `Authorization: <key>` (raw key, no Bearer). Free: 10,000 credits/month, 1 request/second.
- BNB Smart Chain = `evm:56`. Chain parameter names conflict in the docs (`blockchain`/`chainId` on token endpoints,
  `blockchains`/`chainIds` on wallet endpoints): the client sends both and remembers the working variant.
- `GET /token/trader-positions` (`address`, `limit` up to 1000, `offset`, `label`, `walletAddresses`) - 1 credit per call.
  Response `{ data: [...], totalCount }`; item: `walletAddress, realizedPnlUSD, unrealizedPnlUSD, buys, sells, volumeBuyUSD,
  volumeSellUSD, avgBuyPriceUSD, firstTradeAt, lastTradeAt, walletFundAt, labels[], percentageOfTotalSupply, tokenAmountUSD, fundingInfo`.
  Labels: sniper, insider, bundler, proTrader, smartTrader, freshTrader, freshTrader30d, dev, liquidityPool, locker.
- `GET /wallet/trades` (`wallet`, `limit` max 100, `offset`, `order`, `from`/`to` in ms) - not in the credit table, so 1 credit per call.
  Response `{ data: [...], pagination }`; item: `type` (buy|sell), `operation` (regular|mev|mev_sandwiched|deposit|withdrawal|bond),
  `baseToken{address,symbol,decimals}`, `quoteToken`, `baseTokenAmount`, `baseTokenAmountUSD`, `quoteTokenAmountUSD`,
  `baseTokenPriceUSD`, `date` (ms), `transactionHash`, `labels`.
- `GET /wallet/analysis` costs 5 credits and is limited to 5 requests/minute: NOT used (trades are cheaper and richer).
- Not verified: whether `percentageOfTotalSupply` is a fraction or a percent.

## RPC (memory / design)
- Wallet monitoring uses `eth_getLogs` with topic filters only (no contract address), one range per run.
  Some free BSC nodes refuse that or cap the block range: use a NodeReal / Ankr / QuickNode style endpoint
  (comma-separate several URLs in `BSC_RPC_URL` for fail-over). BSC block time is about 0.45 s.
- Live trading only supports PancakeSwap V2 router `0x10ED43C718714eb63d5aA57B78B54704E256024E` with a WBNB pair.

## Token market data (memory)
- DexScreener `GET /tokens/v1/bsc/{addr1,addr2,...}` (up to 30), 300 requests/minute, no key. Pair fields used:
  `chainId, dexId, pairAddress, baseToken, quoteToken, priceUsd, priceNative, liquidity.usd, volume.*, priceChange.*, txns.h1, pairCreatedAt (ms), marketCap, fdv`.
- GeckoTerminal (docs, confirmed shape) `GET https://api.geckoterminal.com/api/v2/networks/bsc/trending_pools?duration=5m|1h|6h|24h`,
  keyless, about 30 calls/minute, header `Accept: application/json;version=20230302`. Pool id `bsc_<pool>`, `relationships.base_token.data.id = bsc_<token>`.

## Token security (memory)
- GoPlus `GET https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=<addr>` -> `result[<lowercase addr>]`;
  flags are strings "0"/"1"; tax and percent fields are fractions as strings ("0.05" = 5%).
- honeypot.is `GET https://api.honeypot.is/v2/IsHoneypot?address=<addr>&chainID=56` -> `honeypotResult.isHoneypot`,
  `simulationSuccess`, `simulationResult.buyTax/sellTax` (percent), `summary.risk`.

## DEXTools (NOT verified)
- v2 base is believed to be `https://public-api.dextools.io/{plan}/v2` with header `x-api-key`;
  paths believed to be `/ranking/bsc/gainers`, `/ranking/bsc/hotpools`, `/token/bsc/{address}/audit`.
  The developer portal renders with JavaScript and could not be read; the adapter is defensive and optional
  (any error is logged and the free sources carry on). Set `DEXTOOLS_PLAN` to the plan name of your key.

## Deployment tooling (docs, read 2026-12-10)
`scripts/deploy.ts` (run by the GitHub Action) relies on these wrangler 4 behaviours:
- `wrangler d1 list --json` lists databases (field names are not documented: the code reads `uuid`, `database_id` or `id`).
- `wrangler d1 create <NAME>` creates the database; `wrangler d1 migrations apply <DB> --remote` applies `migrations/`
  and, when run in CI / non-interactively, skips the confirmation prompt. Applied migrations are never re-run: never edit
  `0001_init.sql` after the first deploy, add `0002_*.sql` instead.
- `wrangler deploy --secrets-file <json|.env>` uploads secrets together with the new version; secrets not named in the file are kept.
  The script writes the file with mode 0600 in a temp directory and deletes it in a `finally` block.
- The Cloudflare token needs the "Edit Cloudflare Workers" template plus Account -> D1 -> Edit.

## Not verified (checked only by mocks)
1. Every third-party response shape above (DexScreener, GeckoTerminal, GoPlus, honeypot.is, Mobula, DEXTools): run `/selftest` in Telegram right after the first deploy.
2. Mobula `percentageOfTotalSupply` units, and the Mobula chain parameter names (the client tries the variants and remembers the one that works).
3. The `viem` package (`viem/accounts` `privateKeyToAccount().signTransaction`) was not installed in the build sandbox (network off); CI installs it and typechecks.
4. The 10 ms CPU limit of Workers Free: could not be measured locally. Use Workers Paid for the full cycle.
5. Live trading on mainnet (PancakeSwap V2 / WBNB pairs only). Paper mode is the default; test live with a very small `BUY_AMOUNT_BNB` first.
6. Wallets whose swaps are executed by a relayer / router contract (the wallet is not the transaction sender) may be missed by the monitor.
