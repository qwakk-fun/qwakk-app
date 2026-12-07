# Qwakk indexer

Reads QoreChain blocks (RPC) and AMM state (REST), writes pools, swaps,
liquidity events, candles and LP snapshots to PostgreSQL, and serves them on
port 4400. `schema.sql` is applied on every start and only ever adds things.

Run it locally with `npm run indexer` from `qwakk-app` (or `./dev.sh`).

## Network

| Variable | Default | Meaning |
| --- | --- | --- |
| `QWAKK_NETWORK` | `testnet` | `testnet` (QoreChain Diana, `qorechain-diana`) or `mainnet` (`qorechain-vladi`). Picks the default endpoints and the curated token list. |
| `QORECHAIN_REST_URL` | network preset | Overrides the REST endpoint (for example a private node). The other network's public endpoint is ignored with a warning. |
| `QORECHAIN_RPC_URL` | network preset | Same, for the RPC endpoint. |
| `QWAKK_INDEXER_ADOPT_CHAIN_ID` | unset | Only for an old database written before chain ids were recorded: confirms which chain it holds. Without it such a database is treated as testnet data. |

The presets mirror `lib/qwakk-network.ts` (the indexer image ships only this
folder, so it keeps its own copy in `indexer-config.ts`).

### Chain id guard

On start the indexer reads the chain id from the RPC (`/status`,
`node_info.network`) and the REST gateway (`/cosmos/base/tendermint/v1beta1/node_info`).
It refuses to start, with a clear error, when:

- the node serves a different chain than `QWAKK_NETWORK` names,
- REST and RPC serve different chains,
- the database is labelled with another chain (`indexer_state.chain_id`).

A new database is labelled on its first start. Every sync tick checks the RPC
chain id again and writes nothing if it changed. Use one database per network.

## Start height

| Variable | Default | Meaning |
| --- | --- | --- |
| `QWAKK_INDEXER_START_HEIGHT` | unset | First block to index on a fresh database. |

On a fresh database without `QWAKK_INDEXER_START_HEIGHT`, indexing starts at
the earliest pool's creation block when pools already exist (no swap can be
older than its pool), otherwise at the chain tip. It never starts below the
node's earliest kept block.

- **Testnet (Diana)** prunes old blocks (about 6 days kept on 2026-10-31). If a
  saved height falls behind the earliest kept block, the gap is logged, stored
  in `indexer_state.pruned_gap` and indexing resumes at the earliest kept block.
- **Mainnet** keeps every block (earliest height 1) and had no pools and only
  `uqor` on 2026-10-31. Start at the tip, the default. If pools exist by the
  time the mainnet indexer first runs, the default above starts at the first
  pool's creation block. To keep history from before the first pool (for
  example a token's registration), set `QWAKK_INDEXER_START_HEIGHT` to that
  block on the first start only.

A fresh database records its first indexed block in
`indexer_state.history_start_height`. Databases created before that key
existed do not have it; readers fall back to the earliest stored swap or
liquidity event (see `GET /pnl/:address`).

Far behind the tip, the indexer finds AMM blocks with the RPC `tx_search` and
reads only those. Before trusting the search it checks that it finds an AMM
event already known to the database; otherwise it scans every block.

## Health

| Variable | Default | Meaning |
| --- | --- | --- |
| `QWAKK_INDEXER_MAX_LAG` | `600` | Blocks behind the tip before `/health` is not ok. Same default as the web's deep health check. |
| `QWAKK_INDEXER_MAX_SYNC_AGE_SECONDS` | `120` | Seconds without sync progress before `/health` reports `stalled`. |

- `GET /livez`: `200 {"ok":true}` while the process answers. Use it for container restarts.
- `GET /health`: `200` when ok, `503` otherwise.

```json
{
  "network": "testnet",
  "ok": true,
  "status": "ok",
  "chainId": "qorechain-diana",
  "height": "9236634",
  "chainHeight": "9236650",
  "lag": 16,
  "maxLag": 600,
  "lastSyncAt": "2026-10-31T20:00:00.000Z",
  "lastErrorAt": null
}
```

`status` is `starting` (no sync yet), `ok`, `lagging` (more than `maxLag`
behind) or `stalled` (no progress for `maxSyncAgeSeconds`). `height` is the
last indexed block.

## Retention

A job runs every `QWAKK_RETENTION_INTERVAL_MINUTES` and logs what it pruned.
Raw swaps and liquidity events are never deleted.

| Variable | Default | What is pruned |
| --- | --- | --- |
| `QWAKK_RETENTION` | on | `off` disables the whole job. |
| `QWAKK_RETENTION_INTERVAL_MINUTES` | `60` | How often the job runs (minimum 5). |
| `QWAKK_RETENTION_CANDLES_1M_DAYS` | `7` | 1m candles older than this. The API serves 24 hours of them (minimum 2). |
| `QWAKK_RETENTION_CANDLES_5M_DAYS` | `14` | 5m candles older than this. The API serves 3 days of them (minimum 4). |
| `QWAKK_RETENTION_SWAP_RAW_EVENT_DAYS` | `30` | `swaps.raw_event` of older swaps is emptied to `{}`. Amounts, denoms, sender and price stay. |
| `QWAKK_RETENTION_LP_SNAPSHOT_DAYS` | `90` | LP snapshots older than this, only when no season is set (`QWAKK_POINTS_SEASON_START_HEIGHT` is 0 or unset). When a season start height is set, only snapshots below it are pruned, whether or not points are public, because scoring rebuilds the season from them either way. The latest snapshot of every position is always kept. |

Setting any period to `0` keeps that data forever. The 1h, 4h and 1d candles
are not pruned; latest prices are read from 1h candles so they survive 1m
pruning.

4h candles replaced 6h. On every start, before the first sync, the indexer
fills 4h candles that are missing from the stored 1h candles (open of the first
hour, close of the last, high and low extremes, summed volume and trades), so
history indexed before 4h existed gets charts without a reindex or manual SQL.
Buckets that already have a 4h row are left untouched. Old 6h rows stay in the
table, are no longer written or served, and `interval=6h` answers 400.

## Endpoints

- `GET /markets`: every pool with quote-oriented prices, volume, TVL and `low_liquidity`.
  `low_liquidity_reason` is `unknown_decimals`, `empty`, `dust_reserve`,
  `below_min_tvl` or `price_outlier`. `price_outlier`: the pool's own price is
  more than 2x away (either way) from the reference prices of its tokens (see
  Reference prices below). Its `price_quote` stays the pool's real price, and
  its `tvl_quote` values the base side at the reference price instead of
  doubling the quote side. A pool that is part of a token's reference route
  is never judged against itself.

  Reference prices (`indexer/token-pricing.ts`, shared by `/markets`,
  `/pools/:id` and `/pnl`): a token's QOR price comes from a route, either a
  direct token/QOR pool or one pool into a hub token plus that hub's own
  direct QOR pool. Each pool contributes its price after its last trade (the
  reserves right after that swap; the execution price only for swaps indexed
  before post-swap reserves were stored), else its reserves (constant product
  only). Among routes that can pay out at least 5 QOR (half
  of QOR's 10 QOR minimum TVL) and have no dust side, the one holding the most
  of the token (in the token's own base units) is the reference. Depth is
  counted in the token, never at a pool's own price, so a crumb of a token
  next to a lot of QOR cannot win, and a pile of a token next to a crumb of
  QOR cannot pay out the minimum. A hub is used only when its direct QOR pool
  is also its own reference. No route deep enough: the token is unpriced.
- `GET /pools/:id?interval=1m|5m|1h|4h|1d`: one pool, its candles (`candles` B per A, `quote_candles` quote per base) and its latest 60 swaps.
- `GET /positions/:address`: the address's open LP positions from indexed data:

```json
{
  "address": "qor1...",
  "indexedHeight": "9236634",
  "positions": [
    {
      "poolId": "1",
      "tokenA": "erc20:0x0229...",
      "tokenB": "uqor",
      "tokenASymbol": "fETH",
      "tokenBSymbol": "QOR",
      "tokenADecimals": 18,
      "tokenBDecimals": 6,
      "lpDenom": "amm-lp/1",
      "lpBalance": "1000022",
      "lpSupply": "1000022",
      "reserveA": "980129",
      "reserveB": "1020319",
      "source": "snapshot_and_events",
      "asOfHeight": "9005181"
    }
  ]
}
```

  The balance is the latest hourly LP snapshot (the chain's LP balance query)
  plus LP minted and burned by the address's later events, or the sum of its
  events when no snapshot exists yet (`source`: `snapshot`,
  `snapshot_and_events`, `events`). `lpBalance` is `null` with `source`
  `incomplete` when an event did not carry an LP amount; read that pool from
  the chain. Positions opened while the indexer was not indexing (for example
  inside a pruned gap) only appear once they have an indexed event.
- `GET /pnl/:address`: per-token cost basis and profit and loss of a wallet,
  in QOR, with the average-cost method (engine: `cost-basis.ts`, queries: `wallet-pnl.ts`). The web app
  serves it as `GET /api/pnl?address=qor1...` (same body; 400 bad address,
  422 more than 50,000 swaps, 503 unavailable, always fixed copy).

```json
{
  "address": "qor1...",
  "method": "average_cost",
  "unit": { "denom": "uqor", "symbol": "QOR", "decimals": 6 },
  "history": {
    "fromHeight": 9000001,
    "fromTime": "2026-11-12T08:14:03.512Z",
    "source": "indexer_start",
    "indexedHeight": 9300000,
    "gap": null
  },
  "swapsCounted": 3,
  "totals": {
    "valueUqor": "300000000",
    "costBasisUqor": "200000000",
    "unrealizedPnlUqor": "100000000",
    "unrealizedPnlPercent": "50",
    "realizedPnlUqor": "50000000",
    "unpricedTokens": 0,
    "coverage": "complete"
  },
  "tokens": [
    {
      "denom": "erc20:0x97143b771d34ddb9130b807b135ae675a5a963ca",
      "symbol": "fUSD",
      "decimals": 6,
      "held": "200000000",
      "bought": "250000000",
      "sold": "50000000",
      "buys": 2,
      "sells": 1,
      "costBasisAmount": "200000000",
      "costBasisUqor": "200000000",
      "averageCostQor": "1",
      "unknownCostAmount": "0",
      "untrackedOutflowAmount": "0",
      "price": { "qorPerToken": "1.5", "poolId": "2", "route": ["2"], "source": "last_trade", "lowLiquidity": false, "maxValueUqor": "45533143685" },
      "valueUqor": "300000000",
      "valueCapped": false,
      "unrealizedPnlUqor": "100000000",
      "unrealizedPnlPercent": "50",
      "realizedPnlUqor": "50000000",
      "realizedUnknownAmount": "0",
      "costCoverage": "complete",
      "dust": false
    }
  ]
}
```

  Units: token amounts (`held`, `bought`, `sold`, `*Amount`) are base-unit
  integer strings (divide by `10^decimals`); `*Uqor` are signed uqor integer
  strings (divide by `10^6` for QOR); `averageCostQor` and
  `price.qorPerToken` are QOR per whole token; `*Percent` are percent with 2
  decimals, truncated. `decimals` is `null` for an unknown token: its amounts
  are raw base units and it is unpriced.

  Method and edge cases:
  - Swaps are the wallet's indexed `amm_swap` events (any interface,
    `MsgSwapExactIn` and `MsgSwapExactOut` alike, by executed amounts),
    replayed oldest first. QOR is the unit of account and has no row.
  - A swap with QOR on one side costs or pays exactly its QOR side, even in a
    low-liquidity pool: those are the amounts that really changed hands. A
    swap between two other tokens is valued through the input token's QOR
    pool price at that time (the newer of that pool's last trade and reserve
    snapshot at or before the swap), else the output token's. That pool must
    not have been low liquidity at the time, judged on its last snapshot at or
    before the swap (no snapshot: not usable). With neither side usable, the
    bought side gets unknown cost and the sold side unknown proceeds.
  - When both sides of such a swap have a QOR pool price with known reserves,
    the side whose pool was deeper on its scarce side wins: each pool's token
    reserve is valued at the price the other side implies, and the smaller of
    that and its QOR reserve is its depth. A swap's value never exceeds the
    QOR its pricing pool held then.
  - For past swaps, a token's QOR pool is one pairing it with QOR that is not
    low liquidity (the markets page reserve rules: unknown decimals, an empty
    or dust side, or TVL under 10 QOR), then the one holding the most of the
    token.
  - The current price is the token's reference price (see Reference prices
    under `GET /markets`). `price.poolId` is the first pool of the route and
    `price.route` every pool from the token to QOR; `price.source` is
    `last_trade` when every pool on the route priced from its last trade.
  - `price.maxValueUqor`: the most QOR the route can pay out. `valueUqor` is
    never above it (`valueCapped: true` when the cap applied, and the
    known-cost part is capped pro rata), so a holding is never worth more QOR
    than the market behind its price holds.
  - `price.lowLiquidity: true` means the token has routes but none deep
    enough. The best one is returned for display only and is NOT used:
    `valueUqor`, `unrealizedPnlUqor` and `unrealizedPnlPercent` are `null`, the
    token is left out of every total and counts in `totals.unpricedTokens`.
    No route at all, or unknown decimals: `price` is `null`, same treatment.
  - Selling takes from the known-cost and unknown-cost parts of the position
    in proportion. Realized PnL is booked only on the known-cost part with
    known proceeds; the rest is `realizedUnknownAmount`, including units sold
    beyond the swap position (bought before indexed history, faucet,
    transfers, LP withdrawals).
  - Holdings are the live bank balance. Units held beyond the swap position
    are `unknownCostAmount`, never part of PnL. When less is held than the swap
    position (sent away, added to a pool, paid as the Qwakk fee), the held part
    keeps the average cost and the rest is `untrackedOutflowAmount`, not a sale.
  - `unrealizedPnlUqor` is value minus cost of `costBasisAmount` only. Totals
    sum priced tokens; `totals.unrealizedPnlPercent` is over
    `totals.costBasisUqor`.
  - `costCoverage` and `totals.coverage`: `complete` (every holding and sale
    has a known cost, and in totals every holding is priced), `partial`, or
    `none` (nothing with a known cost, including an empty wallet).
  - `history.fromHeight` is the first indexed block (`source`
    `indexer_start`), or on older databases the earliest stored event
    (`earliest_event`, a conservative bound). `fromTime` is the time of the
    earliest stored event. `gap` is a pruned range the indexer skipped.
    Activity outside indexed history shows up only as unknown cost.
  - The Qwakk interface fee is a separate bank transfer, not part of the swap
    event, and is not in the cost basis (0.10 percent of a Qwakk swap by
    default: a QOR fee on a buy is left out of the cost, a token fee on a sell
    shows as untracked outflow). The AMM's own fee is already inside the swap
    amounts.
  - `dust`: a held balance below one millionth of a token (at least 1000
    base units), the pools' dust rule. It is still counted.
- `GET /points/...`: only while `QWAKK_POINTS_ENABLED` is on.
- `GET /rewards/programs` and `GET /rewards/addresses/:address`: only while
  `QWAKK_REWARDS_ENABLED` is on. See Liquidity rewards below.

## Liquidity rewards

A rewards program pays the LPs of one pool in one token, per epoch (7 days by
default, from the program's `anchor`). Programs come from
`QWAKK_REWARDS_PROGRAMS` (see `.env.example`). Testnet only for now.

How an epoch is computed (`rewards-math.ts`, pure and deterministic):

- Input: the pool's hourly LP snapshots (the chain's LP balance query) and its
  `liquidity_removed` events. LP shares cannot be transferred.
- Between two consecutive snapshots of a position, the amount held through the
  whole interval is the earlier balance minus everything removed in between,
  capped by the later balance, as in the points program. Adds count from the
  next interval. A gap is credited for at most `QWAKK_REWARDS_MAX_GAP_HOURS`.
- Minimum hold: each interval is credited with the smallest amount held over
  the trailing `QWAKK_REWARDS_MIN_HOLD_HOURS` before it, so every LP unit earns
  only after it has itself been held that long. Adding to a small long-held
  position earns nothing extra until the new units have waited too, and the
  warm-up hours never earn in any epoch. An epoch reads snapshots from
  `minHold + maxGap + 24` hours before its start, so the window is covered.
- Share-seconds: LP units held times seconds of credited time inside
  [start, end). Excluded addresses are left out of the total, so they do not
  dilute anyone.
- Amount: `floor(budget * share_seconds / total_eligible_share_seconds)`. The
  remainder (dust) stays unallocated and is stored with the epoch.

An epoch settles `QWAKK_REWARDS_MAX_GAP_HOURS + 1` hours after it ends, once
the indexer has ingested up to the latest snapshot it reads. Nothing happens
automatically: the owner runs `rewards-cli.ts` (`npm run rewards -- ...`, or
`node --import tsx indexer/rewards-cli.ts ...` in the indexer container):

1. `status`: every epoch and whether it is running, settled or finalized.
2. `preview --epoch <n>`: shares and amounts, writes nothing (also for the
   running epoch).
3. `finalize --epoch <n> --stage-id <s>`: dry run. The stage id is part of
   every Merkle leaf, so it must be the id the contract assigns next.
4. `finalize --epoch <n> --stage-id <s> --apply --out stage.json`: writes the
   allocations and proofs and the stage JSON
   (`{stage_id, root, total, denom, pool_id, start, end, label}`) for the
   contract CLI's `register_stage`. `start` and `end` are the claim window in
   unix seconds, as the contract expects: from the epoch's end for the
   program's `claimDays` (default 30). The epoch dates are in the label. The
   contract field for `root` is `merkle_root`.
5. After registering on chain: `mark-registered --epoch <n> --stage-id <s> --tx <hash>`.

`verify --epoch <n>` recomputes a finalized epoch with its frozen exclusions
and rules and compares the root. A finalized epoch can be rewritten with
`--replace` until it is registered; a registered one never is. Snapshots of a
rewards pool from shortly before its first epoch are never pruned by retention.

Merkle format (`rewards-merkle.ts`, shared vector in
`tests/fixtures/qwakk-rewards-vector.json`):
`leaf = sha256("qwakk-rewards-v1" || u64_be(stage_id) || u8(len(address)) || address || u128_be(amount))`,
`node = sha256(min(a, b) || max(a, b))`, leaves sorted ascending, an odd last
node carried up unchanged.

Responses (amounts are base units of the reward token, as strings):

- `/rewards/programs`: `{ programs: [{ id, label, poolId, rewardDenom,
  rewardSymbol, rewardDecimals, epochSeconds, epochBudget, firstEpochStartsAt,
  currentEpoch: { number, startsAt, endsAt, budget, participants, warmingUp,
  eligibleShareSeconds, computedAt, throughHeight } | null, epochs: [{ number,
  startsAt, endsAt, status, stageId, root, budget, totalAllocated, dust,
  recipients, finalizedAt, registeredAt, registerTxHash, claimStartsAt,
  claimEndsAt }] }], rules: {
  minHoldHours, maxGapHours } }`. The running epoch is recomputed at most once
  a minute.
- `/rewards/addresses/:address`: `{ address, excluded, claims: [{ programId,
  epoch, stageId, status, startsAt, endsAt, claimStartsAt, claimEndsAt,
  poolId, rewardDenom, rewardSymbol,
  rewardDecimals, amount, shareSeconds, root, leaf, proof }], current: [{
  programId, poolId, rewardDenom, rewardSymbol, rewardDecimals, epoch,
  startsAt, endsAt, status, shareSeconds, totalShareSeconds, sharePpm,
  estimatedAmount, warmingUpHours, minHoldHours, computedAt }] }`. Only a
  `registered` claim can be claimed on chain; whether it was already claimed
  is contract state and is not tracked here. `current.status` is `earning`,
  `warming_up`, `not_earning` or `excluded`; `estimatedAmount` splits the full
  budget by the shares so far and changes until the epoch is finalized.

## Candle prices

Candles, the `/markets` price and its 24h change chart the pool price right
after each swap, read from the pool's reserves at the swap's block height
(`indexer/swap-spot.ts`). A swap's execution price (`swaps.price_b_per_a`)
carries the 30 bps pool fee and its own slippage, so it prints above the pool
after a buy and below it after a sell; it stays on every swap for the trade
list, cost basis, PnL and points. Each swap stores `reserve_a_after`,
`reserve_b_after`, `spot_price_b_per_a` and `spot_source`:

- `reserves`: exact. One read per pool and block at the block height; earlier
  swaps of the same block are walked back from the block-end reserves using
  the event's `protocol_fee` (the burned part that leaves the pool).
- `block_end`: a swap before a liquidity event of the same pool in the same
  block gets the block-end reserves.
- `fee_adjusted`: the height read failed after two retries (pruned state,
  gateway down) or the pool is not constant product. The execution price with
  the swap fee taken out is used. Indexing never waits on the read.
- NULL: swaps indexed before these columns. They chart at their execution
  price until `rebuild-candles.ts --spot` fills them.

## Rebuilding candles

When a token's decimals change, affected pools are listed in
`indexer_state.stale_candle_pools`. `rebuild-candles.ts` rebuilds their swap
prices and candles from raw swaps; see its header. It is never run automatically.
With `--spot` it first reads post-swap reserves from the chain for swaps that
have none (or only the fee-adjusted fallback), then rebuilds the candles from
them. It is a dry run unless `--apply` is given, and `--apply` is safe while
the indexer runs (each pool is rewritten under a table lock).
It refuses to run when `QWAKK_NETWORK` does not match the database's
`indexer_state.chain_id`, or when the database has no label and
`--assume-chain-id` is not given.
