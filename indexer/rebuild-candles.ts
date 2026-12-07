/**
 * Opt-in rebuild of swap prices, post-swap prices and candles from the raw
 * swaps table, with an opt-in backfill of post-swap reserves from the chain.
 *
 * Candles chart the pool price right after each swap (indexer/swap-spot.ts),
 * not the swap's execution price. Two things need this script:
 *
 * - Swaps indexed before post-swap prices existed (swaps.spot_source NULL)
 *   still chart at their execution price. --spot reads each such swap's pool
 *   at its block height (REST header x-cosmos-block-height, one read per pool
 *   and block, four at a time), walks the block's swaps back from the block-end
 *   reserves and rebuilds the candles from the result. Swaps the indexer had
 *   to chart at the fee-adjusted fallback (spot_source 'fee_adjusted') are
 *   read again too. A block whose state the node no longer keeps keeps or gets
 *   the fee-adjusted price; the dry run reports how many reads failed.
 * - When a token's decimals change (a curated fix, corrected chain metadata,
 *   or a token that was unknown becoming known) the indexer does not rewrite
 *   anything; it lists the affected pools in indexer_state.stale_candle_pools
 *   and logs a warning. --stale rebuilds them.
 *
 * Raw swaps (amounts, denoms, heights) are never changed; only
 * swaps.price_b_per_a, the post-swap columns (reserve_a_after,
 * reserve_b_after, spot_price_b_per_a, spot_source) and the pool's candles of
 * the intervals in CANDLE_INTERVALS are rewritten (retired 6h rows are kept).
 *
 * Usage, from qwakk-app (or /app in the indexer container):
 *   npx tsx indexer/rebuild-candles.ts --stale            dry run for the pools the indexer flagged
 *   npx tsx indexer/rebuild-candles.ts --pools 1,4        dry run for chosen pools
 *   npx tsx indexer/rebuild-candles.ts --all              dry run for every pool with swaps
 *   add --spot to backfill post-swap reserves from the chain first (reads only, also in a dry run)
 *   add --apply to write the rebuild (one transaction per pool)
 * In the indexer container use `node --import tsx indexer/rebuild-candles.ts ...`.
 *
 * QWAKK_NETWORK must match the chain the database holds (indexer_state.chain_id),
 * because the curated token list and quote sides differ per network. A
 * database without that label is refused unless --assume-chain-id <chain id>
 * names it (it must match QWAKK_NETWORK). Chain reads use the network's REST
 * URL, or QORECHAIN_REST_URL when set, like the indexer.
 *
 * The database must already have the post-swap columns: deploy the indexer
 * version that writes them first (it applies schema.sql on start).
 *
 * --apply may run while the indexer runs: each pool is rewritten in one
 * transaction that first locks swaps and candles (SHARE ROW EXCLUSIVE) and
 * rereads the pool's swaps, and the indexer writes a swap and its candles in
 * one transaction, so a swap is never counted twice or lost. The indexer just
 * waits for the lock while a pool is rewritten. Chain reads for --spot happen
 * before the lock. Back up the database first in production.
 * It reads DATABASE_URL like the indexer.
 */
import { Pool, type PoolClient } from "pg";

import { CANDLE_INTERVALS, chooseQuoteSide, knownDecimals, type PoolTokenInfo } from "./market-math";
import { databaseNetworkCheck, resolveIndexerNetwork } from "./indexer-config";
import { backfillPoolSpots, createReservesAtHeight, planPoolRebuild, type ReservesAtHeight, type StoredSwap, type SwapSpot } from "./swap-spot";
import { quoteRank } from "./token-registry";

const STALE_POOLS_KEY = "stale_candle_pools";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://qwakk:qwakk_local@localhost:5438/qwakk";
const SPOT_COLUMNS = ["reserve_a_after", "reserve_b_after", "spot_price_b_per_a", "spot_source"];

type SwapRow = {
  id: string; height: string; denom_in: string; amount_in: string; denom_out: string; amount_out: string; executed_at: Date;
  price_b_per_a: string | null; reserve_a_after: string | null; reserve_b_after: string | null; spot_price_b_per_a: string | null; spot_source: string | null;
  protocol_fee: string | null; protocol_fee_bps: string | null; fee_bps: string | null;
};

type Querier = Pick<Pool, "query"> | PoolClient;

function parseArgs(argv: string[]) {
  const apply = argv.includes("--apply");
  const all = argv.includes("--all");
  const stale = argv.includes("--stale");
  const spot = argv.includes("--spot");
  const poolsIndex = argv.indexOf("--pools");
  const pools = poolsIndex >= 0 ? (argv[poolsIndex + 1] ?? "").split(",").filter((id) => /^\d+$/.test(id)) : [];
  if ([all, stale, pools.length > 0].filter(Boolean).length !== 1) {
    throw new Error("Choose exactly one of --stale, --pools <ids> or --all (add --spot to backfill post-swap prices, --apply to write)");
  }
  const assumeIndex = argv.indexOf("--assume-chain-id");
  const assumed = assumeIndex >= 0 ? (argv[assumeIndex + 1] ?? "").trim() || null : null;
  return { apply, all, stale, spot, pools, assumed };
}

/** The pool's swaps in the order the indexer recorded them: block by block, then insertion order. */
async function readSwaps(db: Querier, poolId: string): Promise<StoredSwap[]> {
  const result = await db.query<SwapRow>(
    `SELECT id::text, height::text, denom_in, amount_in::text, denom_out, amount_out::text, executed_at, price_b_per_a::text,
            reserve_a_after::text, reserve_b_after::text, spot_price_b_per_a::text, spot_source,
            raw_event->>'protocol_fee' AS protocol_fee, raw_event->>'protocol_fee_bps' AS protocol_fee_bps, raw_event->>'fee_bps' AS fee_bps
     FROM swaps WHERE pool_id = $1 ORDER BY height ASC, id ASC`,
    [poolId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    height: Number(row.height),
    executedAt: row.executed_at,
    denomIn: row.denom_in,
    amountIn: row.amount_in,
    denomOut: row.denom_out,
    amountOut: row.amount_out,
    priceBPerA: row.price_b_per_a,
    reserveA: row.reserve_a_after,
    reserveB: row.reserve_b_after,
    spotPriceBPerA: row.spot_price_b_per_a,
    spotSource: row.spot_source,
    protocolFee: row.protocol_fee,
    protocolFeeBps: row.protocol_fee_bps,
    feeBps: row.fee_bps,
  }));
}

/** Post-swap reserves read from the chain for the pool's swaps that have none (or only the fallback). */
async function readSpots(db: Pool, poolId: string, pool: { token_a: string; token_b: string; pool_type: string }, reservesAt: ReservesAtHeight) {
  const swaps = await readSwaps(db, poolId);
  const heights = [...new Set(swaps.map((swap) => swap.height))];
  // Liquidity events without a pool id could belong to this pool.
  const liquidity = await db.query<{ height: string }>(
    "SELECT DISTINCT height::text AS height FROM liquidity_events WHERE (pool_id = $1 OR pool_id IS NULL) AND height = ANY($2::bigint[])",
    [poolId, heights],
  );
  return backfillPoolSpots({
    poolId,
    pool: { tokenA: pool.token_a, tokenB: pool.token_b, poolType: pool.pool_type || "constant_product" },
    swaps,
    liquidityHeights: new Set(liquidity.rows.map((row) => Number(row.height))),
    reservesAt,
  });
}

async function rebuildPool(db: Pool, poolId: string, options: { apply: boolean; reservesAt: ReservesAtHeight | null }) {
  const pool = (await db.query<{ token_a: string; token_b: string; pool_type: string }>("SELECT token_a, token_b, pool_type FROM pools WHERE id = $1", [poolId])).rows[0];
  if (!pool) return { poolId, status: "missing pool" };
  const tokens = await db.query<{ denom: string; decimals: number | null }>("SELECT denom, decimals FROM tokens WHERE denom = ANY($1)", [[pool.token_a, pool.token_b, "uqor"]]);
  const decimals = new Map(tokens.rows.map((row) => [row.denom, knownDecimals(row.decimals)]));
  const decimalsA = decimals.get(pool.token_a) ?? null;
  const decimalsB = decimals.get(pool.token_b) ?? null;
  if (decimalsA === null || decimalsB === null) return { poolId, status: "skipped: a token has unknown decimals" };

  const info: PoolTokenInfo = {
    tokenA: pool.token_a,
    tokenB: pool.token_b,
    decimalsA,
    decimalsB,
    qorDecimals: decimals.get("uqor") ?? 6,
    quoteSide: chooseQuoteSide(quoteRank(pool.token_a), quoteRank(pool.token_b)),
  };
  // Chain reads happen before any lock is taken.
  const spot = options.reservesAt ? await readSpots(db, poolId, pool, options.reservesAt) : null;
  const backfill = spot?.spots ?? new Map<string, SwapSpot>();
  const spotSummary = spot ? { spotBlocksRead: spot.heights, spotReads: spot.reads } : {};
  const existingCount = async (querier: Querier) => Number((await querier.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM candles WHERE pool_id = $1 AND interval = ANY($2)", [poolId, Object.keys(CANDLE_INTERVALS)],
  )).rows[0]?.count ?? 0);
  const summarize = (plan: ReturnType<typeof planPoolRebuild>, swaps: number, candlesBefore: number) => ({
    poolId, swaps, swapPricesChanged: plan.pricesChanged, spotPricesChanged: plan.spotsChanged, spotSources: plan.sources, ...spotSummary,
    candlesBefore, candlesAfter: plan.candles.size,
  });

  if (!options.apply) {
    const swaps = await readSwaps(db, poolId);
    return { ...summarize(planPoolRebuild(swaps, info, backfill), swaps.length, await existingCount(db)), status: "dry run" };
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // The indexer writes a swap and its candles in one transaction; holding both tables here means none lands mid-rebuild.
    await client.query("LOCK TABLE swaps, candles IN SHARE ROW EXCLUSIVE MODE");
    const swaps = await readSwaps(client, poolId);
    const plan = planPoolRebuild(swaps, info, backfill);
    const candlesBefore = await existingCount(client);
    for (const update of plan.rewrites) {
      await client.query(
        "UPDATE swaps SET price_b_per_a = $2, reserve_a_after = $3, reserve_b_after = $4, spot_price_b_per_a = $5, spot_source = $6 WHERE id = $1",
        [update.id, update.price, update.reserveA, update.reserveB, update.spotPrice, update.spotSource],
      );
    }
    // Only the intervals the indexer writes are rebuilt; rows of retired intervals (6h) are kept as they are.
    await client.query("DELETE FROM candles WHERE pool_id = $1 AND interval = ANY($2)", [poolId, Object.keys(CANDLE_INTERVALS)]);
    for (const candle of plan.candles.values()) {
      await client.query(
        `INSERT INTO candles (pool_id, interval, start_time, open, high, low, close, volume_qor, volume_quote, transactions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [poolId, candle.interval, candle.startTime, candle.open, candle.high, candle.low, candle.close, candle.volumeQor, candle.volumeQuote ?? null, candle.transactions],
      );
    }
    const stale = (await client.query<{ value: string }>("SELECT value FROM indexer_state WHERE key = $1 FOR UPDATE", [STALE_POOLS_KEY])).rows[0]?.value;
    if (stale !== undefined) {
      const remaining = stale.split(",").filter((id) => /^\d+$/.test(id) && id !== poolId).join(",");
      await client.query("UPDATE indexer_state SET value = $2, updated_at = NOW() WHERE key = $1", [STALE_POOLS_KEY, remaining]);
    }
    await client.query("COMMIT");
    return { ...summarize(plan, swaps.length, candlesBefore), status: "rebuilt" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { network } = resolveIndexerNetwork(process.env);
  const db = new Pool({ connectionString: DATABASE_URL });
  try {
    // The token registry and quote sides follow QWAKK_NETWORK; never rebuild another network's data with them.
    const stored = (await db.query<{ value: string }>("SELECT value FROM indexer_state WHERE key = 'chain_id'")).rows[0]?.value ?? null;
    const check = databaseNetworkCheck({ configured: network.chainId, stored, assumed: args.assumed });
    if (!check.ok) throw new Error(check.reason);
    const columns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'swaps' AND column_name = ANY($1)", [SPOT_COLUMNS],
    );
    if (columns.rowCount !== SPOT_COLUMNS.length) throw new Error("The swaps table has no post-swap price columns yet. Deploy and start the indexer version that adds them first.");
    let poolIds = args.pools;
    if (args.stale) {
      const value = (await db.query<{ value: string }>("SELECT value FROM indexer_state WHERE key = $1", [STALE_POOLS_KEY])).rows[0]?.value ?? "";
      poolIds = value.split(",").filter((id) => /^\d+$/.test(id));
    }
    if (args.all) {
      poolIds = (await db.query<{ id: string }>("SELECT DISTINCT pool_id::text AS id FROM swaps ORDER BY 1")).rows.map((row) => row.id);
    }
    if (!poolIds.length) {
      console.log("No pools to rebuild.");
      return;
    }
    const reservesAt = args.spot ? createReservesAtHeight({ restUrl: network.restUrl }) : null;
    if (args.spot) console.log(`Reading post-swap reserves from ${network.restUrl}`);
    for (const poolId of poolIds) console.log(JSON.stringify(await rebuildPool(db, poolId, { apply: args.apply, reservesAt })));
    if (!args.apply) console.log("Dry run only. Back up the database and add --apply to write.");
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  console.error("Candle rebuild failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
