/**
 * The pool price after each swap ("spot after"), for candles and the headline
 * market price.
 *
 * A swap's execution price (amount out per amount in, swaps.price_b_per_a)
 * carries the 30 bps pool fee and the trade's own slippage, so a buy prints
 * above the pool price and a sell below it. Charted as "the price", a big buy
 * followed by a tiny sell looked like a drop although the tiny sell barely
 * moved the pool. Candles therefore use the pool's reserve ratio right after
 * each swap. The execution price stays on every swap for the trade list,
 * cost basis, PnL and points.
 *
 * Where the post-swap reserves come from (swaps.spot_source):
 * - "reserves": the pool read at the swap's block height through the REST
 *   gateway (header x-cosmos-block-height), which answers with the state at
 *   the end of that block. The last swap of the pool in the block gets those
 *   reserves as they are. Earlier swaps in the same block are reconstructed
 *   exactly by walking the block's swaps backwards: undoing a swap takes the
 *   amount that stayed in the pool (amount in minus the burned protocol fee,
 *   from the event's protocol_fee) back out of the input side and puts the
 *   amount out back on the output side.
 * - "block_end": a swap that sits before a liquidity event of the same pool in
 *   the same block cannot be walked back through it, so it gets the block-end
 *   reserves. Liquidity moves at the pool ratio, so the price is still close.
 * - "fee_adjusted": the height read failed after retries (pruned state, gateway
 *   down) or the pool is not constant product, where the reserve ratio is not
 *   the price. The execution price with the swap fee taken out is used: for a
 *   small trade it is the pool price, for a large one the middle of the move.
 *   Indexing never waits on it, and rebuild-candles.ts --spot can upgrade these
 *   rows later while the state is still kept.
 * - NULL: swaps indexed before this existed. Readers fall back to the
 *   execution price until the backfill fills them.
 */
import { applyTradeToCandles, compareDecimal, priceBPerA, swapTrade, type Candle, type PoolTokenInfo, type SwapAmounts } from "./market-math";

export type SpotSource = "reserves" | "block_end" | "fee_adjusted";
export const SPOT_SOURCES: readonly SpotSource[] = ["reserves", "block_end", "fee_adjusted"];

/** Constant product pools charge 30 bps; 10 of them are burned and leave the pool (x/amm params). */
export const DEFAULT_SWAP_FEE_BPS = 30;
export const DEFAULT_PROTOCOL_FEE_BPS = 10;

const ZERO = BigInt(0);
const BPS = BigInt(10_000);
const DIGITS = /^\d+$/;

export type Reserves = { reserveA: string; reserveB: string };
export type PoolTokens = { tokenA: string; tokenB: string };

/** Fee attributes of an amm_swap event, as strings, when the event carried them. */
export type SwapFees = { protocolFee?: string | null; protocolFeeBps?: string | null; feeBps?: string | null };

/** One AMM event of a pool inside a block, in execution order. */
export type BlockPoolEvent = ({ kind: "swap" } & SwapAmounts & SwapFees) | { kind: "liquidity" };

export type SwapSpot = { reserveA: string | null; reserveB: string | null; source: SpotSource };

function bps(value: string | null | undefined, fallback: number) {
  return value && DIGITS.test(value) && BigInt(value) < BPS ? BigInt(value) : BigInt(fallback);
}

/** The part of a swap's input that is burned and leaves the pool, in base units of the input denom. */
export function protocolFeeOf(swap: Pick<SwapAmounts, "amountIn"> & SwapFees) {
  if (swap.protocolFee && DIGITS.test(swap.protocolFee)) return BigInt(swap.protocolFee);
  // Rows whose raw event was emptied by retention: the chain's protocol fee, truncated like integer math does.
  return (BigInt(swap.amountIn) * bps(swap.protocolFeeBps, DEFAULT_PROTOCOL_FEE_BPS)) / BPS;
}

function positiveReserves(reserves: Reserves | null) {
  if (!reserves || !DIGITS.test(reserves.reserveA) || !DIGITS.test(reserves.reserveB)) return null;
  const a = BigInt(reserves.reserveA);
  const b = BigInt(reserves.reserveB);
  return a > ZERO && b > ZERO ? { a, b } : null;
}

/**
 * Post-swap reserves of every swap of one pool in one block, from the pool's
 * reserves at the end of the block. `events` are the pool's AMM events in
 * execution order; the answer is aligned with them (null for liquidity
 * events). See the file header for "reserves" against "block_end".
 */
export function postSwapReserves(blockEnd: Reserves, events: BlockPoolEvent[], pool: PoolTokens): Array<SwapSpot | null> {
  const end = positiveReserves(blockEnd);
  const result: Array<SwapSpot | null> = events.map(() => null);
  if (!end) return events.map((event) => (event.kind === "swap" ? { reserveA: null, reserveB: null, source: "fee_adjusted" } : null));
  let current: { a: bigint; b: bigint } | null = end;
  const endSpot: SwapSpot = { reserveA: end.a.toString(), reserveB: end.b.toString(), source: "block_end" };
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.kind === "liquidity") {
      current = null;
      continue;
    }
    if (!current) {
      result[index] = endSpot;
      continue;
    }
    result[index] = { reserveA: current.a.toString(), reserveB: current.b.toString(), source: "reserves" };
    // Undo this swap to get the reserves the previous swap left behind.
    const forward = event.denomIn === pool.tokenA && event.denomOut === pool.tokenB;
    const reverse = event.denomIn === pool.tokenB && event.denomOut === pool.tokenA;
    if ((!forward && !reverse) || !DIGITS.test(event.amountIn) || !DIGITS.test(event.amountOut)) {
      current = null;
      continue;
    }
    const kept = BigInt(event.amountIn) - protocolFeeOf(event);
    const out = BigInt(event.amountOut);
    const before: { a: bigint; b: bigint } = forward ? { a: current.a - kept, b: current.b + out } : { a: current.a + out, b: current.b - kept };
    current = before.a > ZERO && before.b > ZERO ? before : null;
  }
  return result;
}

/**
 * The execution price with the swap fee taken out, token B per token A. The
 * fallback when the post-swap reserves are unknown (see the file header).
 */
export function feeAdjustedPriceBPerA(swap: SwapAmounts & SwapFees, pool: PoolTokens & { decimalsA: number; decimalsB: number }) {
  const forward = swap.denomIn === pool.tokenA && swap.denomOut === pool.tokenB;
  const reverse = swap.denomIn === pool.tokenB && swap.denomOut === pool.tokenA;
  if (!forward && !reverse) return null;
  if (!DIGITS.test(swap.amountIn) || !DIGITS.test(swap.amountOut)) return null;
  const inAfterFee = (BigInt(swap.amountIn) * (BPS - bps(swap.feeBps, DEFAULT_SWAP_FEE_BPS))).toString();
  const out = (BigInt(swap.amountOut) * BPS).toString();
  return forward
    ? priceBPerA(inAfterFee, pool.decimalsA, out, pool.decimalsB)
    : priceBPerA(out, pool.decimalsA, inAfterFee, pool.decimalsB);
}

/**
 * The price a swap is charted at, token B per token A: the reserve ratio
 * after it when the reserves are known, else the fee-adjusted execution price.
 */
export function swapSpotPriceBPerA(spot: SwapSpot, swap: SwapAmounts & SwapFees, pool: PoolTokenInfo) {
  const reserves = spot.source === "fee_adjusted" ? null : positiveReserves(spot.reserveA !== null && spot.reserveB !== null ? { reserveA: spot.reserveA, reserveB: spot.reserveB } : null);
  if (reserves) return priceBPerA(reserves.a.toString(), pool.decimalsA, reserves.b.toString(), pool.decimalsB);
  return feeAdjustedPriceBPerA(swap, pool);
}

export type HeightReadResult = { status: "ok"; reserves: Reserves } | { status: "unavailable"; reason: "pruned" | "mismatch" | "error" };

/** One REST answer: HTTP status, the height the gateway says it answered at, and the JSON body. */
export type HeightAnswer = { status: number; height: string | null; body: unknown };
export type HeightFetch = (url: string, height: number) => Promise<HeightAnswer>;

/** Reads a REST path at a block height through the documented x-cosmos-block-height header. */
export const fetchAtHeight: HeightFetch = async (url, height) => {
  const response = await fetch(url, { headers: { Accept: "application/json", "x-cosmos-block-height": String(height) }, signal: AbortSignal.timeout(15_000) });
  const header = response.headers.get("grpc-metadata-x-cosmos-block-height") ?? response.headers.get("x-cosmos-block-height");
  return { status: response.status, height: header, body: await response.json().catch(() => null) };
};

/** True when the node no longer keeps the state at that height. Retrying will not help. */
function isPrunedAnswer(body: unknown) {
  const message = body && typeof body === "object" && "message" in body ? String((body as { message?: unknown }).message ?? "") : "";
  return /failed to load state|pruned|version does not exist|lowest height/i.test(message);
}

export type ReservesAtHeightOptions = {
  restUrl: string;
  fetchAt?: HeightFetch;
  /** Waits between attempts; its length + 1 is the number of attempts. */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  /** Answers kept, newest last; a block's pools are asked once. */
  cacheSize?: number;
};

/**
 * Reserves of a pool at the end of a block, cached per (pool, height). Only a
 * verified answer counts: the gateway must say it answered at that height and
 * the pool must hold the expected tokens. Gateway lag (a height it does not
 * have yet) is retried; pruned state is not. Never throws.
 */
export function createReservesAtHeight(options: ReservesAtHeightOptions) {
  const fetchAt = options.fetchAt ?? fetchAtHeight;
  const delays = options.retryDelaysMs ?? [500, 1_500];
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const cacheSize = options.cacheSize ?? 512;
  const cache = new Map<string, Promise<HeightReadResult>>();

  async function readOnce(poolId: string, height: number, tokens: PoolTokens): Promise<HeightReadResult | "retry"> {
    let answer: HeightAnswer;
    try {
      answer = await fetchAt(`${options.restUrl}/qorechain/amm/v1/pools/${encodeURIComponent(poolId)}`, height);
    } catch {
      return "retry";
    }
    if (answer.status < 200 || answer.status >= 300) return isPrunedAnswer(answer.body) ? { status: "unavailable", reason: "pruned" } : "retry";
    if (answer.height !== String(height)) return { status: "unavailable", reason: "mismatch" };
    const pool = (answer.body as { pool?: { token_a?: unknown; token_b?: unknown; reserve_a?: unknown; reserve_b?: unknown } } | null)?.pool;
    if (!pool || pool.token_a !== tokens.tokenA || pool.token_b !== tokens.tokenB) return { status: "unavailable", reason: "mismatch" };
    const reserves = { reserveA: String(pool.reserve_a ?? ""), reserveB: String(pool.reserve_b ?? "") };
    return positiveReserves(reserves) ? { status: "ok", reserves } : { status: "unavailable", reason: "mismatch" };
  }

  async function read(poolId: string, height: number, tokens: PoolTokens): Promise<HeightReadResult> {
    for (let attempt = 0; ; attempt += 1) {
      const result = await readOnce(poolId, height, tokens);
      if (result !== "retry") return result;
      if (attempt >= delays.length) return { status: "unavailable", reason: "error" };
      await sleep(delays[attempt]);
    }
  }

  return (poolId: string, height: number, tokens: PoolTokens): Promise<HeightReadResult> => {
    const key = `${poolId}@${height}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = read(poolId, height, tokens);
    cache.set(key, pending);
    // Transient failures are not kept, so a retried block asks again.
    pending.then((result) => {
      if (result.status === "unavailable" && result.reason === "error") cache.delete(key);
    });
    while (cache.size > cacheSize) cache.delete(cache.keys().next().value as string);
    return pending;
  };
}

export type ReservesAtHeight = ReturnType<typeof createReservesAtHeight>;

/**
 * Post-swap reserves for one pool's swaps in one block. Non constant product
 * pools and failed reads give "fee_adjusted" for every swap.
 */
export async function blockSwapSpots(input: {
  poolId: string;
  height: number;
  pool: PoolTokens & { poolType: string };
  events: BlockPoolEvent[];
  reservesAt: ReservesAtHeight;
}): Promise<{ spots: Array<SwapSpot | null>; read: HeightReadResult | null }> {
  const fallback = () => input.events.map((event): SwapSpot | null => (event.kind === "swap" ? { reserveA: null, reserveB: null, source: "fee_adjusted" } : null));
  if (input.pool.poolType !== "constant_product") return { spots: fallback(), read: null };
  const read = await input.reservesAt(input.poolId, input.height, input.pool);
  if (read.status !== "ok") return { spots: fallback(), read };
  return { spots: postSwapReserves(read.reserves, input.events, input.pool), read };
}

/** A stored swap as the backfill and rebuild read it. */
export type StoredSwap = SwapAmounts & SwapFees & {
  id: string;
  height: number;
  executedAt: Date;
  priceBPerA: string | null;
  reserveA: string | null;
  reserveB: string | null;
  spotPriceBPerA: string | null;
  spotSource: string | null;
};

/** Swaps whose spot price the backfill (re)reads: never filled, or filled by the fallback. */
export function needsSpotBackfill(swap: Pick<StoredSwap, "spotSource">) {
  return swap.spotSource === null || swap.spotSource === "fee_adjusted";
}

/**
 * Backfill of one pool's post-swap reserves from height reads. `swaps` are the
 * pool's stored swaps in indexing order (height, then id). Every block that
 * holds a swap needing a spot price is read once, and all of that block's
 * swaps are walked together. The stored rows do not say how swaps and
 * liquidity events of one block interleave, so a block with a liquidity event
 * of the pool (`liquidityHeights`) gives every swap there the block-end
 * reserves ("block_end"). Returns spots only for swaps that need one.
 */
export async function backfillPoolSpots(input: {
  poolId: string;
  pool: PoolTokens & { poolType: string };
  swaps: StoredSwap[];
  liquidityHeights: Set<number>;
  reservesAt: ReservesAtHeight;
  concurrency?: number;
}) {
  const byHeight = new Map<number, StoredSwap[]>();
  for (const swap of input.swaps) byHeight.set(swap.height, [...(byHeight.get(swap.height) ?? []), swap]);
  const heights = [...byHeight.entries()].filter(([, swaps]) => swaps.some(needsSpotBackfill)).map(([height]) => height);
  const spots = new Map<string, SwapSpot>();
  const reads = { ok: 0, pruned: 0, mismatch: 0, error: 0 };
  let next = 0;
  const worker = async () => {
    while (next < heights.length) {
      const height = heights[next++];
      const swaps = byHeight.get(height) ?? [];
      const events: BlockPoolEvent[] = swaps.map((swap) => ({
        kind: "swap", denomIn: swap.denomIn, amountIn: swap.amountIn, denomOut: swap.denomOut, amountOut: swap.amountOut,
        protocolFee: swap.protocolFee ?? null, protocolFeeBps: swap.protocolFeeBps ?? null, feeBps: swap.feeBps ?? null,
      }));
      // Order unknown: a trailing marker sends every swap of the block to the block-end reserves.
      if (input.liquidityHeights.has(height)) events.push({ kind: "liquidity" });
      const { spots: blockSpots, read } = await blockSwapSpots({ poolId: input.poolId, height, pool: input.pool, events, reservesAt: input.reservesAt });
      if (read) reads[read.status === "ok" ? "ok" : read.reason] += 1;
      swaps.forEach((swap, index) => {
        const spot = blockSpots[index];
        if (spot && needsSpotBackfill(swap)) spots.set(swap.id, spot);
      });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(input.concurrency ?? 4, heights.length)) }, worker));
  return { spots, heights: heights.length, reads };
}

function sameDecimal(stored: string | null, computed: string | null) {
  if (stored === null || computed === null) return stored === computed;
  try {
    return compareDecimal(stored, computed) === 0;
  } catch {
    return false;
  }
}

export type SwapRewrite = {
  id: string;
  price: string | null;
  reserveA: string | null;
  reserveB: string | null;
  spotPrice: string | null;
  spotSource: SpotSource | null;
};

/**
 * Recomputes one pool's swap prices, post-swap prices and candles from stored
 * swaps (in indexing order) and, for --spot, freshly read spots. Candles use
 * the post-swap price and fall back to the execution price only for swaps
 * that never got one. Returns the swap rows that change and the candles.
 */
export function planPoolRebuild(swaps: StoredSwap[], info: PoolTokenInfo, backfill: Map<string, SwapSpot> = new Map()) {
  const candles = new Map<string, Candle>();
  const rewrites: SwapRewrite[] = [];
  const sources: Record<SpotSource | "none", number> = { reserves: 0, block_end: 0, fee_adjusted: 0, none: 0 };
  let pricesChanged = 0;
  let spotsChanged = 0;
  for (const swap of swaps) {
    const trade = swapTrade(swap, info);
    const fresh = backfill.get(swap.id);
    const storedSource = SPOT_SOURCES.includes(swap.spotSource as SpotSource) ? swap.spotSource as SpotSource : null;
    const spot: SwapSpot | null = fresh ?? (storedSource ? { reserveA: swap.reserveA, reserveB: swap.reserveB, source: storedSource } : null);
    const spotPrice = spot && trade.price !== null ? swapSpotPriceBPerA(spot, swap, info) : null;
    sources[spot?.source ?? "none"] += 1;
    const priceChanged = !sameDecimal(swap.priceBPerA, trade.price);
    const spotChanged = !sameDecimal(swap.spotPriceBPerA, spotPrice)
      || (spot?.source ?? null) !== storedSource
      || !sameDecimal(swap.reserveA, spot?.reserveA ?? null)
      || !sameDecimal(swap.reserveB, spot?.reserveB ?? null);
    if (priceChanged) pricesChanged += 1;
    if (spotChanged) spotsChanged += 1;
    if (priceChanged || spotChanged) {
      rewrites.push({ id: swap.id, price: trade.price, reserveA: spot?.reserveA ?? null, reserveB: spot?.reserveB ?? null, spotPrice, spotSource: spot?.source ?? null });
    }
    const chartPrice = spotPrice ?? trade.price;
    if (chartPrice !== null) applyTradeToCandles(candles, swap.executedAt, chartPrice, trade.volumeQor, trade.volumeQuote);
  }
  return { candles, rewrites, pricesChanged, spotsChanged, sources };
}
