import assert from "node:assert/strict";
import test from "node:test";

import { candleInQuote, priceChangePercent, type PoolTokenInfo, type SwapAmounts } from "../indexer/market-math";
import {
  backfillPoolSpots, blockSwapSpots, createReservesAtHeight, feeAdjustedPriceBPerA, planPoolRebuild, postSwapReserves, protocolFeeOf, swapSpotPriceBPerA,
  type BlockPoolEvent, type HeightAnswer, type StoredSwap, type SwapFees,
} from "../indexer/swap-spot";
import { lastTradePoolRatio } from "../indexer/token-pricing";

// Pool 6 on QoreChain Diana: QWAKK (token A, 6 decimals) against QOR (token B, 6 decimals).
const QWAKK = "erc20:0xa5b3c3Fb92E2E89555F9909b9004C65F3542eE23";
const QOR = "uqor";
const POOL6: PoolTokenInfo = { tokenA: QWAKK, tokenB: QOR, decimalsA: 6, decimalsB: 6, qorDecimals: 6, quoteSide: "b" };
// Reserves read at heights 11451263 and 11451264 (the block of the buy below).
const BEFORE_BUY = { reserveA: "230135485700594", reserveB: "337892555359364" };
const AFTER_BUY = { reserveA: "230030824443274", reserveB: "338046600805718" };
// amm_swap of tx 8061CB7E...: 154,199.646 QOR in, 104,661.25732 QWAKK out, 10 bps burned.
const BUY = { denomIn: QOR, amountIn: "154199646000", denomOut: QWAKK, amountOut: "104661257320", protocolFee: "154199646", protocolFeeBps: "10", feeBps: "30" };
// tx 3A36ECEA...: 9.99 QWAKK in, 14.636969 QOR out, in a later block.
const SELL = { denomIn: QWAKK, amountIn: "9990000", denomOut: QOR, amountOut: "14636969", protocolFee: "9990", protocolFeeBps: "10", feeBps: "30" };
const AFTER_SELL = { reserveA: "230030834423284", reserveB: "338046586168749" };

const swapEvent = (swap: SwapAmounts & SwapFees): BlockPoolEvent => ({ kind: "swap", ...swap });

function stored(id: string, height: number, at: string, swap: SwapAmounts & SwapFees, spot: Partial<StoredSwap> = {}): StoredSwap {
  return {
    id, height, executedAt: new Date(at), priceBPerA: null, reserveA: null, reserveB: null, spotPriceBPerA: null, spotSource: null, ...swap, ...spot,
  };
}

/** A mock REST gateway: reserves per height, with every request recorded. */
function gateway(reserves: Record<number, { reserveA: string; reserveB: string } | "pruned" | "down">, tokens = { tokenA: QWAKK, tokenB: QOR }) {
  const calls: Array<{ url: string; height: number }> = [];
  const fetchAt = async (url: string, height: number): Promise<HeightAnswer> => {
    calls.push({ url, height });
    const entry = reserves[height];
    if (entry === "down" || entry === undefined) throw new Error("connect ECONNREFUSED");
    if (entry === "pruned") return { status: 500, height: null, body: { code: 2, message: `failed to load state at height ${height}; no commit info found` } };
    return { status: 200, height: String(height), body: { pool: { token_a: tokens.tokenA, token_b: tokens.tokenB, reserve_a: entry.reserveA, reserve_b: entry.reserveB } } };
  };
  return { calls, fetchAt };
}

const noSleep = async () => undefined;

test("the post-swap price of the real buy is the pool price, not the execution price", () => {
  const [spot] = postSwapReserves(AFTER_BUY, [swapEvent(BUY)], POOL6);
  assert.deepEqual(spot, { ...AFTER_BUY, source: "reserves" });
  assert.equal(swapSpotPriceBPerA(spot!, BUY, POOL6), "1.469570878702305732");
  // The execution price carries the fee and slippage: about 0.26% above the pool.
  assert.equal(priceChangePercent("1.473321169155623898", "1.469570878702305732"), "0.2551");
});

test("walking a block back from its end reserves reproduces the chain's earlier state exactly", () => {
  // A made-up earlier swap in the same block: its post-swap reserves are the real buy's pre-swap reserves.
  const earlier = { denomIn: QOR, amountIn: "1000000", denomOut: QWAKK, amountOut: "600000", protocolFee: "1000", protocolFeeBps: "10", feeBps: "30" };
  const [first, second] = postSwapReserves(AFTER_BUY, [swapEvent(earlier), swapEvent(BUY)], POOL6);
  assert.deepEqual(first, { ...BEFORE_BUY, source: "reserves" });
  assert.deepEqual(second, { ...AFTER_BUY, source: "reserves" });
});

test("a buy then a tiny sell does not chart as a drop", () => {
  const swaps = [
    stored("1", 11451264, "2026-12-07T15:02:45Z", BUY, { reserveA: AFTER_BUY.reserveA, reserveB: AFTER_BUY.reserveB, spotSource: "reserves" }),
    stored("2", 11451270, "2026-12-07T15:03:06Z", SELL, { reserveA: AFTER_SELL.reserveA, reserveB: AFTER_SELL.reserveB, spotSource: "reserves" }),
  ];
  const plan = planPoolRebuild(swaps, POOL6);
  const buyMinute = plan.candles.get("1m|2026-12-07T15:02:00.000Z")!;
  const sellMinute = plan.candles.get("1m|2026-12-07T15:03:00.000Z")!;
  assert.equal(buyMinute.close, "1.469570878702305732");
  assert.equal(sellMinute.close, "1.469570751313726985");
  // Under 0.0001%, truncated to 4 decimals: no move. The execution prices showed about -0.55%.
  assert.equal(priceChangePercent(sellMinute.close, buyMinute.close), "0");
  assert.equal(priceChangePercent("1.465162062062062062", "1.473321169155623898"), "-0.5537");
  // Volume and trade counts still come from the swaps themselves.
  const hour = plan.candles.get("1h|2026-12-07T15:00:00.000Z")!;
  assert.equal(hour.transactions, 2);
  assert.equal(hour.volumeQor, "154214.282969");
});

test("a liquidity event later in the block stops the walk: earlier swaps get the block-end reserves", () => {
  const events: BlockPoolEvent[] = [swapEvent(SELL), { kind: "liquidity" }, swapEvent(BUY)];
  const [sell, liquidity, buy] = postSwapReserves(AFTER_BUY, events, POOL6);
  assert.equal(liquidity, null);
  assert.deepEqual(buy, { ...AFTER_BUY, source: "reserves" });
  assert.deepEqual(sell, { ...AFTER_BUY, source: "block_end" });
});

test("without a protocol_fee attribute the burned part follows the protocol fee bps, truncated", () => {
  assert.equal(protocolFeeOf({ amountIn: "154199646000", protocolFee: "154199646" }), BigInt(154199646));
  assert.equal(protocolFeeOf({ amountIn: "154199646000" }), BigInt(154199646));
  assert.equal(protocolFeeOf({ amountIn: "1999", protocolFeeBps: "10" }), BigInt(1));
  const [first] = postSwapReserves(AFTER_BUY, [swapEvent({ ...BUY, protocolFee: "" }), swapEvent(BUY)], POOL6);
  assert.deepEqual(first, { ...BEFORE_BUY, source: "reserves" });
});

test("the fee-adjusted fallback takes the 30 bps fee out of the execution price", () => {
  // Buy: execution 1.473321, pool before 1.468233 and after 1.469571; the fallback lands mid-move.
  assert.equal(feeAdjustedPriceBPerA(BUY, POOL6), "1.468901205648157027");
  // Sell of 9.99 QWAKK: execution 1.465162, the pool after is 1.469571.
  assert.equal(feeAdjustedPriceBPerA(SELL, POOL6), "1.469570774385217715");
  assert.equal(swapSpotPriceBPerA({ reserveA: null, reserveB: null, source: "fee_adjusted" }, SELL, POOL6), "1.469570774385217715");
  assert.equal(feeAdjustedPriceBPerA({ ...SELL, denomIn: "uother" }, POOL6), null);
});

test("quote side a pools invert the post-swap candles into quote per base", () => {
  // QOR as token A (the quote), a token B priced in QOR.
  const pool: PoolTokenInfo = { tokenA: QOR, tokenB: "ufoo", decimalsA: 6, decimalsB: 6, qorDecimals: 6, quoteSide: "a" };
  const buy = { denomIn: QOR, amountIn: "10000000", denomOut: "ufoo", amountOut: "4900000", protocolFee: "10000" };
  const sell = { denomIn: "ufoo", amountIn: "100000", denomOut: QOR, amountOut: "201000", protocolFee: "100" };
  const swaps = [
    stored("1", 10, "2026-12-07T10:00:05Z", buy, { reserveA: "110000000", reserveB: "50000000", spotSource: "reserves" }),
    stored("2", 11, "2026-12-07T10:00:30Z", sell, { reserveA: "109799000", reserveB: "50099900", spotSource: "reserves" }),
  ];
  const minute = planPoolRebuild(swaps, pool).candles.get("1m|2026-12-07T10:00:00.000Z")!;
  // Stored B per A: 50/110 then 50.0999/109.799.
  assert.equal(minute.open, "0.454545454545454545");
  const quoted = candleInQuote(minute, "a")!;
  assert.equal(quoted.open, "2.200000000000000002");
  assert.equal(quoted.close, "2.191601180840680325");
  // Inverting swaps high and low.
  assert.equal(quoted.high, quoted.open);
  assert.equal(quoted.low, quoted.close);
});

test("reserves at a height are verified, cached per pool and height, and retried only when it can help", async () => {
  const mock = gateway({ 11451264: AFTER_BUY, 100: "pruned", 7: "down" });
  const sleeps: number[] = [];
  const reservesAt = createReservesAtHeight({ restUrl: "https://rest.example", fetchAt: mock.fetchAt, retryDelaysMs: [10, 20], sleep: async (ms) => { sleeps.push(ms); } });
  const tokens = { tokenA: QWAKK, tokenB: QOR };

  assert.deepEqual(await reservesAt("6", 11451264, tokens), { status: "ok", reserves: AFTER_BUY });
  assert.deepEqual(await reservesAt("6", 11451264, tokens), { status: "ok", reserves: AFTER_BUY });
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(mock.calls[0], { url: "https://rest.example/qorechain/amm/v1/pools/6", height: 11451264 });

  // Pruned state is final: one call, no waiting.
  assert.deepEqual(await reservesAt("6", 100, tokens), { status: "unavailable", reason: "pruned" });
  assert.equal(mock.calls.length, 2);
  assert.deepEqual(sleeps, []);

  // A gateway that is down is retried, then given up on, and not cached.
  assert.deepEqual(await reservesAt("6", 7, tokens), { status: "unavailable", reason: "error" });
  assert.equal(mock.calls.length, 5);
  assert.deepEqual(sleeps, [10, 20]);
  await reservesAt("6", 7, tokens);
  assert.equal(mock.calls.length, 8);

  // Another pool's tokens, or an answer at another height, never count.
  assert.deepEqual(await reservesAt("6", 11451264, { tokenA: QOR, tokenB: QWAKK }), { status: "ok", reserves: AFTER_BUY }, "cached by pool and height");
  const wrongHeight = createReservesAtHeight({ restUrl: "", fetchAt: async () => ({ status: 200, height: "999", body: { pool: { token_a: QWAKK, token_b: QOR, reserve_a: "1", reserve_b: "1" } } }), sleep: noSleep });
  assert.deepEqual(await wrongHeight("6", 5, tokens), { status: "unavailable", reason: "mismatch" });
  const wrongPool = createReservesAtHeight({ restUrl: "", fetchAt: gateway({ 5: AFTER_BUY }, { tokenA: QOR, tokenB: "ufoo" }).fetchAt, sleep: noSleep });
  assert.deepEqual(await wrongPool("6", 5, tokens), { status: "unavailable", reason: "mismatch" });
});

test("a gateway that lags one block is retried until it answers", async () => {
  let calls = 0;
  const reservesAt = createReservesAtHeight({
    restUrl: "",
    sleep: noSleep,
    fetchAt: async (_url, height) => {
      calls += 1;
      return calls === 1
        ? { status: 400, height: null, body: { message: "invalid height: cannot query with height in the future" } }
        : { status: 200, height: String(height), body: { pool: { token_a: QWAKK, token_b: QOR, ...{ reserve_a: AFTER_BUY.reserveA, reserve_b: AFTER_BUY.reserveB } } } };
    },
  });
  assert.deepEqual(await reservesAt("6", 9, { tokenA: QWAKK, tokenB: QOR }), { status: "ok", reserves: AFTER_BUY });
  assert.equal(calls, 2);
});

test("a failed height read never holds a block: its swaps fall back to the fee-adjusted price", async () => {
  const mock = gateway({ 5: "pruned" });
  const reservesAt = createReservesAtHeight({ restUrl: "", fetchAt: mock.fetchAt, sleep: noSleep });
  const pool = { tokenA: QWAKK, tokenB: QOR, poolType: "constant_product" };
  const result = await blockSwapSpots({ poolId: "6", height: 5, pool, events: [swapEvent(BUY), { kind: "liquidity" }], reservesAt });
  assert.deepEqual(result.spots, [{ reserveA: null, reserveB: null, source: "fee_adjusted" }, null]);
  assert.deepEqual(result.read, { status: "unavailable", reason: "pruned" });
  const plan = planPoolRebuild([stored("1", 5, "2026-12-07T15:02:45Z", BUY)], POOL6, new Map([["1", result.spots[0]!]]));
  assert.equal(plan.rewrites[0].spotPrice, "1.468901205648157027");
  assert.equal(plan.rewrites[0].spotSource, "fee_adjusted");

  // Stable pools: the reserve ratio is not the price, so nothing is read.
  const stable = await blockSwapSpots({ poolId: "9", height: 5, pool: { ...pool, poolType: "stableswap" }, events: [swapEvent(BUY)], reservesAt });
  assert.deepEqual(stable.spots, [{ reserveA: null, reserveB: null, source: "fee_adjusted" }]);
  assert.equal(stable.read, null);
  assert.equal(mock.calls.length, 1);
});

test("the backfill reads each block once and fills only swaps without an exact post-swap price", async () => {
  const earlier = { denomIn: QOR, amountIn: "1000000", denomOut: QWAKK, amountOut: "600000", protocolFee: "1000", protocolFeeBps: "10", feeBps: "30" };
  const swaps = [
    stored("1", 4, "2026-12-07T15:00:00Z", SELL, { reserveA: "1", reserveB: "2", spotSource: "reserves" }),
    stored("2", 11451264, "2026-12-07T15:02:45Z", earlier),
    stored("3", 11451264, "2026-12-07T15:02:45Z", BUY, { spotSource: "fee_adjusted" }),
    stored("4", 20, "2026-12-07T15:05:00Z", SELL),
    stored("5", 21, "2026-12-07T15:06:00Z", SELL),
  ];
  const mock = gateway({ 11451264: AFTER_BUY, 20: AFTER_SELL, 21: "pruned" });
  const reservesAt = createReservesAtHeight({ restUrl: "", fetchAt: mock.fetchAt, sleep: noSleep });
  const result = await backfillPoolSpots({
    poolId: "6",
    pool: { tokenA: QWAKK, tokenB: QOR, poolType: "constant_product" },
    swaps,
    liquidityHeights: new Set([20]),
    reservesAt,
  });
  assert.deepEqual(mock.calls.map((call) => call.height).sort((a, b) => a - b), [20, 21, 11451264]);
  assert.equal(result.heights, 3);
  assert.deepEqual(result.reads, { ok: 2, pruned: 1, mismatch: 0, error: 0 });
  assert.equal(result.spots.has("1"), false);
  assert.deepEqual(result.spots.get("2"), { ...BEFORE_BUY, source: "reserves" });
  assert.deepEqual(result.spots.get("3"), { ...AFTER_BUY, source: "reserves" });
  // Block 20 also had a liquidity event; the stored rows do not say in which order.
  assert.deepEqual(result.spots.get("4"), { ...AFTER_SELL, source: "block_end" });
  assert.deepEqual(result.spots.get("5"), { reserveA: null, reserveB: null, source: "fee_adjusted" });

  const plan = planPoolRebuild(swaps, POOL6, result.spots);
  assert.deepEqual(plan.sources, { reserves: 3, block_end: 1, fee_adjusted: 1, none: 0 });
  assert.equal(plan.rewrites.find((row) => row.id === "3")?.spotPrice, "1.469570878702305732");
});

test("a rebuild without --spot keeps legacy swaps at their execution price and changes no post-swap column", () => {
  const swaps = [stored("1", 4, "2026-12-07T15:02:45Z", BUY, { priceBPerA: "1.473321169155623898" })];
  const plan = planPoolRebuild(swaps, POOL6);
  assert.deepEqual(plan.rewrites, []);
  assert.equal(plan.candles.get("1m|2026-12-07T15:02:00.000Z")!.close, "1.473321169155623898");
  assert.deepEqual(plan.sources, { reserves: 0, block_end: 0, fee_adjusted: 0, none: 1 });
});

test("a decimals fix recomputes post-swap prices from the stored reserves", () => {
  const swaps = [stored("1", 4, "2026-12-07T15:02:45Z", BUY, {
    priceBPerA: "1.473321169155623898", reserveA: AFTER_BUY.reserveA, reserveB: AFTER_BUY.reserveB, spotPriceBPerA: "1.469570878702305732", spotSource: "reserves",
  })];
  assert.deepEqual(planPoolRebuild(swaps, POOL6).rewrites, []);
  const plan = planPoolRebuild(swaps, { ...POOL6, decimalsA: 7 });
  assert.equal(plan.rewrites[0].spotPrice, "14.695708787023057323");
  assert.equal(plan.rewrites[0].price, "14.733211691556238988");
  assert.equal(plan.rewrites[0].spotSource, "reserves");
});

test("token reference prices use the pool price after the last trade when it is stored", () => {
  const pool = { tokenA: QWAKK, tokenB: QOR, poolType: "constant_product" };
  assert.deepEqual(lastTradePoolRatio(pool, BUY, AFTER_BUY), { num: BigInt(AFTER_BUY.reserveB), den: BigInt(AFTER_BUY.reserveA) });
  // Older swaps: the execution ratio, as before.
  assert.deepEqual(lastTradePoolRatio(pool, BUY, { reserveA: null, reserveB: null }), { num: BigInt(BUY.amountIn), den: BigInt(BUY.amountOut) });
  // A stable pool's reserve ratio is not its price.
  assert.deepEqual(lastTradePoolRatio({ ...pool, poolType: "stableswap" }, BUY, AFTER_BUY), { num: BigInt(BUY.amountIn), den: BigInt(BUY.amountOut) });
  assert.equal(lastTradePoolRatio(pool, null, AFTER_BUY), null);
});
