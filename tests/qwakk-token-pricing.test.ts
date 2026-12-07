import assert from "node:assert/strict";
import test from "node:test";

import { buildLedger, qorPerToken, swapValueUqor, valuePortfolio, type TokenMeta, type TokenPrice } from "../indexer/cost-basis";
import { dustThreshold, liquidityStatus, pairFigures, poolTvlAtReference } from "../indexer/market-math";
import {
  minQorCapacityUqor, poolPriceCheck, poolTokenPrice, tokenReferences, tradeRatioBPerA, type PricingPool, type TokenReference,
} from "../indexer/token-pricing";
import { lowLiquidityCopy, lowLiquidityNotice } from "../lib/qwakk-market-view";
import { CAPPED_VALUE_HINT, CAPPED_VALUE_TAG, parsePnlReport } from "../lib/qwakk-pnl-display";
import { capValueUqor } from "../lib/qwakk-portfolio";

const QOR = "uqor";
const FETH = "erc20:0x02292293c13880a26242690eb70a0e42b8e91c28";
const FUSD = "erc20:0x97143b771d34ddb9130b807b135ae675a5a963ca";
const FBTC = "erc20:0x4604e7e45b2ecdbfbdc157103f5b2b62cb16451a";
const QCAT = "erc20:0xqcat";
const QWAKK = "erc20:0xqwakk";
const T6 = "erc20:0xsix";
const T18 = "erc20:0xeighteen";

const DECIMALS: Record<string, number> = { [QOR]: 6, [FETH]: 18, [FUSD]: 6, [FBTC]: 8, [QCAT]: 6, [QWAKK]: 6, [T6]: 6, [T18]: 18 };
/** 5 QOR: half of QOR's 10 QOR minimum TVL. */
const MIN = minQorCapacityUqor("10");

function pool(id: string, tokenA: string, reserveA: string, tokenB: string, reserveB: string, tradeBPerA: PricingPool["tradeBPerA"] = null): PricingPool {
  return { id, poolType: "constant_product", tokenA, tokenB, decimalsA: DECIMALS[tokenA], decimalsB: DECIMALS[tokenB], reserveA, reserveB, tradeBPerA };
}

/** Diana pools as /api/markets reported them on 2026-11-29. */
const LIVE = [
  pool("7", QCAT, "25473162146768", QOR, "2143076524375"),
  pool("4", FBTC, "868558", QOR, "28299263783"),
  pool("1", FETH, "4357462924471", QOR, "5979604189375"),
  pool("2", FUSD, "213799685", QOR, "45533143685"),
  pool("5", FBTC, "122179", FUSD, "122423"),
  pool("6", QWAKK, "123386430713187", QOR, "729579703050"),
  pool("3", FETH, "68452607103215782", FUSD, "839503173"),
];

/** QOR per whole token of a reference, as a number for range checks. */
function qorPer(references: Map<string, TokenReference>, denom: string) {
  const route = references.get(denom)?.reference;
  return route ? Number(qorPerToken(route.ratio.num, route.ratio.den, DECIMALS[denom])) : null;
}

function priceFrom(references: Map<string, TokenReference>, denom: string): [string, TokenPrice] {
  const route = references.get(denom)?.shown;
  assert.ok(route, `a route for ${denom}`);
  return [denom, { ratio: route.ratio, poolId: route.poolIds[0], route: route.poolIds, source: route.source, lowLiquidity: route.thin, maxValueUqor: route.qorCapacity }];
}

const meta = new Map<string, TokenMeta>(Object.entries(DECIMALS).map(([denom, decimals]) => [denom, { symbol: denom, decimals }]));

test("the live fETH/QOR pool cannot price fETH: the deep route through fUSD does", () => {
  const references = tokenReferences(LIVE, MIN);
  const feth = references.get(FETH)?.reference;
  assert.deepEqual(feth?.poolIds, ["3", "2"], "fETH/fUSD, then fUSD/QOR");
  const price = qorPer(references, FETH) as number;
  assert.ok(price > 2_000_000 && price < 3_000_000, `about 2.5M QOR per fETH, got ${price}`);
  assert.equal(qorPer(references, FUSD) !== null && (qorPer(references, FUSD) as number) > 200, true);
  assert.deepEqual(references.get(FBTC)?.reference?.poolIds, ["4"]);
  assert.deepEqual(references.get(QWAKK)?.reference?.poolIds, ["6"]);
  assert.deepEqual(references.get(QCAT)?.reference?.poolIds, ["7"]);

  const outliers = LIVE.filter((entry) => poolPriceCheck(entry, references).outlier).map((entry) => entry.id).sort();
  assert.deepEqual(outliers, ["1", "5"], "pool 1 (about 1.37T QOR per fETH) and pool 5 (fBTC at 101 fUSD)");
});

test("the affected wallet's fETH is valued near the deep route, never at about 1.37T QOR per fETH", () => {
  // Pool 1's last trade: about 1376166839844.43 QOR per fETH, i.e. 1.37616683984443 uqor per base unit.
  const live = LIVE.map((entry) => entry.id === "1" ? { ...entry, tradeBPerA: { num: BigInt("137616683984443"), den: BigInt("100000000000000") } } : entry);
  const references = tokenReferences(live, MIN);
  // qor1nz8q... held about 0.00957 fETH: 13172136905236141 uqor at the bad price.
  const held = "9571660000000000";
  const ledger = buildLedger([{ denomIn: QOR, amountIn: "19254000000", denomOut: FETH, amountOut: held }]);
  const { tokens, totals } = valuePortfolio({ ledger, balances: new Map([[FETH, held]]), prices: new Map([priceFrom(references, FETH)]), meta });
  const feth = tokens[0];
  assert.equal(feth.price?.lowLiquidity, false);
  assert.deepEqual(feth.price?.route, ["3", "2"]);
  const perToken = Number(feth.price?.qorPerToken);
  assert.ok(perToken > 2_000_000 && perToken < 3_000_000, `price ${perToken}`);
  const value = BigInt(feth.valueUqor as string);
  assert.ok(value > BigInt(20_000_000_000) && value < BigInt(30_000_000_000), `about 25K QOR, got ${value}`);
  assert.equal(feth.valueCapped, false);
  assert.ok(BigInt(totals.valueUqor) < BigInt(1_000_000_000_000), "nowhere near 13 billion QOR");
});

test("an imbalanced pool just above the old dust threshold neither prices the token nor passes as healthy", () => {
  // 18 decimals: the old dust line is 1e12 base units. This pool holds 1.1e12 against 1M QOR.
  const thinReserve = "1100000000000";
  assert.ok(BigInt(thinReserve) > dustThreshold(18));
  const thin = pool("11", T18, thinReserve, QOR, "1000000000000");
  // A real market: 10 tokens against 10,000 QOR (1,000 QOR per token).
  const deep = pool("12", T18, "10000000000000000000", QOR, "10000000000");
  const references = tokenReferences([thin, deep], MIN);
  assert.deepEqual(references.get(T18)?.reference?.poolIds, ["12"]);
  assert.equal(qorPer(references, T18), 1000);

  const reserves = { poolType: "constant_product", reserveA: thinReserve, reserveB: "1000000000000", decimalsA: 18, decimalsB: 6, quoteSide: "b" as const };
  assert.deepEqual(liquidityStatus(reserves, "2000000", "10"), { lowLiquidity: false, reason: null }, "the reserve rules alone miss it");

  const check = poolPriceCheck(thin, references);
  assert.equal(check.outlier, true);
  const figures = pairFigures({
    poolType: "constant_product", decimalsA: 18, decimalsB: 6, reserveA: thinReserve, reserveB: "1000000000000",
    priceBPerA: null, price24hAgoBPerA: null, volumeQuote24h: null, quoteSide: "b", minTvl: "10", priceCheck: check,
  });
  assert.deepEqual(figures.liquidity, { lowLiquidity: true, reason: "price_outlier" });
  assert.equal(figures.tvlQuote, "1000000.0011", "1M QOR plus 0.0000011 token at 1,000 QOR, not 2M");
  assert.ok(Number(figures.spotPriceQuote) > 9e11, "the pool's own price is still reported as it is");
  assert.equal(poolPriceCheck(deep, references).outlier, false, "the reference pool is never judged against itself");
});

test("a token whose only route is thin stays unpriced", () => {
  // 3 QOR against 3 tokens: under the 5 QOR a reference route must be able to pay out.
  const references = tokenReferences([pool("21", T6, "3000000", QOR, "3000000")], MIN);
  assert.equal(references.get(T6)?.reference, null);
  assert.equal(references.get(T6)?.shown?.thin, true, "still shown for display");
  const { tokens, totals } = valuePortfolio({ ledger: new Map(), balances: new Map([[T6, "1000000"]]), prices: new Map([priceFrom(references, T6)]), meta });
  assert.equal(tokens[0].valueUqor, null);
  assert.equal(tokens[0].price?.lowLiquidity, true);
  assert.equal(totals.unpricedTokens, 1);
  assert.equal(totals.valueUqor, "0");

  // A dust side is never a reference either, whatever QOR sits next to it.
  const dust = tokenReferences([pool("22", T18, "999999999999", QOR, "5000000000000")], MIN);
  assert.equal(dust.get(T18)?.reference, null);
});

test("a token whose only route is imbalanced is valued no higher than the route can pay out", () => {
  // The live pool 1 alone: nothing deeper exists to compare with.
  const alone = [pool("1", FETH, "4357462924471", QOR, "5979604189375")];
  const references = tokenReferences(alone, MIN);
  assert.deepEqual(references.get(FETH)?.reference?.poolIds, ["1"]);
  const held = "9571660000000000";
  const { tokens, totals } = valuePortfolio({ ledger: new Map(), balances: new Map([[FETH, held]]), prices: new Map([priceFrom(references, FETH)]), meta });
  assert.equal(tokens[0].valueCapped, true);
  assert.equal(tokens[0].valueUqor, "5979604189375", "capped at the pool's QOR, about 5.98M QOR instead of 13 billion");
  assert.equal(tokens[0].price?.maxValueUqor, "5979604189375");
  assert.equal(totals.valueUqor, "5979604189375");
});

test("a healthy pool prices and values exactly as before", () => {
  // 1,000 QWAKK against 50 QOR, last trade at 0.05 QOR.
  const healthy = pool("31", QWAKK, "1000000000", QOR, "50000000", { num: BigInt(1), den: BigInt(20) });
  const references = tokenReferences([healthy], MIN);
  const route = references.get(QWAKK)?.reference;
  assert.deepEqual(route?.poolIds, ["31"]);
  assert.equal(route?.source, "last_trade");
  assert.deepEqual(route?.ratio, { num: BigInt(1), den: BigInt(20) });
  assert.equal(poolPriceCheck(healthy, references).outlier, false);

  const held = "10000000";
  const ledger = buildLedger([{ denomIn: QOR, amountIn: "400000", denomOut: QWAKK, amountOut: held }]);
  const { tokens } = valuePortfolio({ ledger, balances: new Map([[QWAKK, held]]), prices: new Map([priceFrom(references, QWAKK)]), meta });
  assert.equal(tokens[0].valueUqor, "500000", "10 QWAKK at 0.05 QOR, no cap");
  assert.equal(tokens[0].valueCapped, false);
  assert.equal(tokens[0].unrealizedPnlUqor, "100000");

  const figures = pairFigures({
    poolType: "constant_product", decimalsA: 6, decimalsB: 6, reserveA: "1000000000", reserveB: "50000000",
    priceBPerA: "0.05", price24hAgoBPerA: null, volumeQuote24h: null, quoteSide: "b", minTvl: "10", priceCheck: poolPriceCheck(healthy, references),
  });
  assert.equal(figures.tvlQuote, "100", "twice the quote side, as before");
  assert.deepEqual(figures.liquidity, { lowLiquidity: false, reason: null });
});

test("6 and 18 decimal tokens with the same markets get the same price and value", () => {
  const six = tokenReferences([pool("41", T6, "10000000", QOR, "20000000000"), pool("42", T6, "1000", QOR, "900000000000")], MIN);
  const eighteen = tokenReferences([pool("41", T18, "10000000000000000000", QOR, "20000000000"), pool("42", T18, "1000000000000000", QOR, "900000000000")], MIN);
  assert.equal(qorPer(six, T6), 2000);
  assert.equal(qorPer(eighteen, T18), 2000);
  assert.deepEqual(six.get(T6)?.reference?.poolIds, ["41"]);
  assert.deepEqual(eighteen.get(T18)?.reference?.poolIds, ["41"]);
  const value = (references: Map<string, TokenReference>, denom: string, held: string) =>
    valuePortfolio({ ledger: new Map(), balances: new Map([[denom, held]]), prices: new Map([priceFrom(references, denom)]), meta }).tokens[0].valueUqor;
  assert.equal(value(six, T6, "1500000"), "3000000000");
  assert.equal(value(eighteen, T18, "1500000000000000000"), "3000000000");
});

test("a deflated pool cannot drag a token's price down", () => {
  const real = pool("51", T6, "1000000000", QOR, "1000000000000");
  // A pile of the token against 1 QOR: under the payout minimum.
  const crumb = pool("52", T6, "50000000000", QOR, "1000000");
  const references = tokenReferences([real, crumb], MIN);
  assert.deepEqual(references.get(T6)?.reference?.poolIds, ["51"]);
  assert.equal(poolPriceCheck(crumb, references).outlier, true);
});

test("no two-hop route goes through a hub whose own QOR pool is mispriced", () => {
  // fETH's direct pool is the imbalanced live pool 1, its real market is fETH/fUSD/QOR.
  // QCAT trades only against fETH: valuing it through pool 1 would be absurd.
  const qcatFeth = pool("61", QCAT, "1000000000", FETH, "100000000000000000");
  const references = tokenReferences([...LIVE.filter((entry) => entry.id !== "7"), qcatFeth], MIN);
  assert.deepEqual(references.get(FETH)?.reference?.poolIds, ["3", "2"]);
  assert.equal(references.get(QCAT)?.reference ?? null, null, "unpriced rather than priced through pool 1");
  assert.equal(references.get(QCAT)?.shown ?? null, null);
});

test("a swap between two tokens takes its value from the deeper side's pool", () => {
  // Sell 0.001 fETH for 12.2 fUSD. fETH's QOR pool is the imbalanced pool 1, fUSD's is pool 2.
  const swap = {
    denomIn: FETH, amountIn: "1000000000000000", denomOut: FUSD, amountOut: "12200000",
    priceIn: { num: BigInt("5979604189375"), den: BigInt("4357462924471") },
    priceOut: { num: BigInt("45533143685"), den: BigInt("213799685") },
    depthIn: { tokenReserve: BigInt("4357462924471"), qorReserve: BigInt("5979604189375") },
    depthOut: { tokenReserve: BigInt("213799685"), qorReserve: BigInt("45533143685") },
  };
  const value = swapValueUqor(swap) as bigint;
  assert.equal(value, (BigInt("12200000") * BigInt("45533143685")) / BigInt("213799685"), "about 2,598 QOR through fUSD");
  // Without reserves the old order applies, capped at nothing.
  assert.equal(swapValueUqor({ ...swap, depthIn: undefined, depthOut: undefined }), (BigInt("1000000000000000") * BigInt("5979604189375")) / BigInt("4357462924471"));
  // One side only: never above what that pool held in QOR.
  assert.equal(swapValueUqor({ ...swap, priceOut: null, depthOut: null }), BigInt("5979604189375"));
});

test("helpers: trade ratios, pool prices, the capacity minimum and reference TVL", () => {
  const entry = { tokenA: FETH, tokenB: QOR };
  assert.deepEqual(tradeRatioBPerA(entry, { denomIn: QOR, amountIn: "10", denomOut: FETH, amountOut: "4" }), { num: BigInt(10), den: BigInt(4) });
  assert.deepEqual(tradeRatioBPerA(entry, { denomIn: FETH, amountIn: "4", denomOut: QOR, amountOut: "9" }), { num: BigInt(9), den: BigInt(4) });
  assert.equal(tradeRatioBPerA(entry, { denomIn: FUSD, amountIn: "4", denomOut: QOR, amountOut: "9" }), null);
  assert.equal(tradeRatioBPerA(entry, { denomIn: QOR, amountIn: "0", denomOut: FETH, amountOut: "4" }), null);
  assert.equal(poolTokenPrice({ ...pool("1", FETH, "4", QOR, "8"), poolType: "stableswap" }, FETH), null, "no reserve price for other curves");
  assert.deepEqual(poolTokenPrice(pool("1", FETH, "4", QOR, "8"), QOR)?.ratio, { num: BigInt(4), den: BigInt(8) });
  assert.equal(minQorCapacityUqor("10"), BigInt(5_000_000));
  assert.equal(minQorCapacityUqor(null), BigInt(0));
  const reserves = { poolType: "constant_product", reserveA: "2000000", reserveB: "3000000", decimalsA: 6, decimalsB: 6, quoteSide: "a" as const };
  // Quote is A (2 units); base B (3 units) at 0.5 B per A is worth 6 A.
  assert.equal(poolTvlAtReference(reserves, { num: BigInt(1), den: BigInt(2) }), "8");
});

test("the app caps a holding at the route's payout and explains an outlier pool plainly", () => {
  assert.equal(capValueUqor(BigInt(100), "40"), BigInt(40));
  assert.equal(capValueUqor(BigInt(10), "40"), BigInt(10));
  assert.equal(capValueUqor(BigInt(10), null), BigInt(10));
  assert.equal(capValueUqor(null, "40"), null);
  const copy = lowLiquidityCopy("price_outlier");
  assert.match(copy, /deeper pools/);
  assert.doesNotMatch(copy, /\u2014/);
  const report = parsePnlReport({
    address: "qor1nz8qhn0ygmg4jwnt9gceel4f20xzzzxgpssw8x", history: { fromHeight: 1, fromTime: null, source: "indexer_start", indexedHeight: 2, gap: null }, swapsCounted: 0,
    totals: { valueUqor: "0", costBasisUqor: "0", unrealizedPnlUqor: "0", unrealizedPnlPercent: null, realizedPnlUqor: "0", unpricedTokens: 0, coverage: "none" },
    tokens: [{
      denom: FETH, symbol: "fETH", decimals: 18, held: "1", bought: "0", sold: "0", buys: 0, sells: 0, costBasisAmount: "0", costBasisUqor: "0", averageCostQor: null,
      unknownCostAmount: "1", untrackedOutflowAmount: "0", price: { qorPerToken: "2611878.2", poolId: "3", route: ["3", "2"], source: "spot", lowLiquidity: false, maxValueUqor: "45533143685" },
      valueUqor: "2", valueCapped: false, unrealizedPnlUqor: null, unrealizedPnlPercent: null, realizedPnlUqor: "0", realizedUnknownAmount: "0", costCoverage: "none", dust: true,
    }],
  });
  assert.equal(report?.tokens[0].price?.maxValueUqor, "45533143685");
  assert.equal(report?.tokens[0].valueCapped, false);
  assert.doesNotMatch(`${CAPPED_VALUE_TAG} ${CAPPED_VALUE_HINT}`, /\u2014/);
});

test("each low-liquidity reason gets its own heading, and an outlier pool is never called thin", () => {
  const outlier = lowLiquidityNotice("price_outlier");
  assert.equal(outlier.heading, "Price far off from deeper pools");
  for (const text of [outlier.heading, outlier.detail, outlier.priceNote, outlier.chartNote]) {
    assert.doesNotMatch(text, /too little|\bthin\b|real liquidity|low-liquidity/i);
  }
  assert.match(outlier.detail, /check the quote/);
  assert.equal(lowLiquidityNotice("dust_reserve").heading, "This pool is too thin to trade");
  assert.equal(lowLiquidityNotice("empty").heading, "This pool is too thin to trade");
  assert.equal(lowLiquidityNotice("below_min_tvl").heading, "Low-liquidity pool");
  assert.equal(lowLiquidityNotice("unknown_decimals").heading, "Token decimals not confirmed");
  assert.equal(lowLiquidityNotice(null).heading, "Low-liquidity pool");
  for (const reason of ["empty", "dust_reserve", "below_min_tvl", "unknown_decimals", "price_outlier", null]) {
    const notice = lowLiquidityNotice(reason);
    assert.ok(notice.detail.startsWith(lowLiquidityCopy(reason)));
    assert.doesNotMatch(Object.values(notice).join(" "), /\u2014/);
  }
});
