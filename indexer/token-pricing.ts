/**
 * Reference QOR prices for tokens, chosen across every pool so that one thin
 * or badly imbalanced pool can never value a token.
 *
 * A route turns a token into QOR: a direct token/QOR pool, or one pool into a
 * hub token plus that hub's own direct QOR pool (two hops). Every route has:
 * - its price, uqor per base unit of the token (each pool's price after its
 *   last trade, else its reserves when it is constant product);
 * - its token depth: how many base units of the token it holds. For two hops
 *   it is the smaller of the token reserve of the first pool and the hub
 *   reserve of the second pool, counted in the token at the first pool's price;
 * - its QOR capacity: the most uqor it can pay out (the QOR reserve, and for
 *   two hops also the hub side of the first pool at the hub's price).
 *
 * The reference is the route holding the most of the token among routes that
 * can pay out at least the minimum QOR. Depth is counted in the token itself,
 * so no pool's own price decides how deep it is:
 * - an inflated pool (a crumb of the token against a lot of QOR) holds little
 *   of the token and loses to any real market;
 * - a deflated pool (a pile of the token against a crumb of QOR) cannot pay
 *   out the minimum, and to win anyway it would have to hold more of the token
 *   than the real market does, which arbitrage takes for a crumb of QOR.
 * Values are also capped at the reference route's QOR capacity: a holding is
 * never worth more QOR than the route could pay for it.
 *
 * Integer math only (BigInt). Pure, so the server, /pnl and tests share it.
 */

import { dustThreshold } from "./market-math";

export const QOR_DENOM = "uqor";

/** Exact price: `num` base units of one token per `den` base units of another. Both positive. */
export type PriceRatio = { num: bigint; den: bigint };

/** A pool as the pricing reads it: latest reserves and last trade, both in base units. */
export type PricingPool = {
  id: string;
  poolType: string;
  tokenA: string;
  tokenB: string;
  /** Null when the token's decimals are unknown: the pool then prices nothing. */
  decimalsA: number | null;
  decimalsB: number | null;
  reserveA: string | null;
  reserveB: string | null;
  /**
   * Pool price after the last trade (lastTradePoolRatio), token B base units
   * per token A base unit. Null without a trade.
   */
  tradeBPerA: PriceRatio | null;
};

export type PriceSource = "last_trade" | "spot";

export type PriceRoute = {
  /** Pools from the token to QOR, in order. */
  poolIds: string[];
  /** uqor per base unit of the token. */
  ratio: PriceRatio;
  source: PriceSource;
  /** Base units of the token the route holds (see the module comment). */
  tokenDepth: bigint;
  /** The most uqor the route can pay out. */
  qorCapacity: bigint;
  /** A dust side or a QOR capacity under the minimum: shown at most, never a reference. */
  thin: boolean;
};

export type TokenReference = {
  /** The route that values the token, or null when no route is deep enough. */
  reference: PriceRoute | null;
  /** The reference, else the best thin route, for display only. */
  shown: PriceRoute | null;
};

/** A pool price more than this factor away from the reference (either way) is an outlier. */
export const PRICE_OUTLIER_FACTOR = BigInt(2);

const ZERO = BigInt(0);
const ONE = BigInt(1);
const DIGITS = /^\d+$/;

function positive(value: string | null | undefined) {
  if (!DIGITS.test(value ?? "")) return null;
  const amount = BigInt(value as string);
  return amount > ZERO ? amount : null;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a;
  let y = b;
  while (y > ZERO) [x, y] = [y, x % y];
  return x;
}

function reduce(ratio: PriceRatio): PriceRatio {
  const divisor = gcd(ratio.num, ratio.den);
  return divisor > ONE ? { num: ratio.num / divisor, den: ratio.den / divisor } : ratio;
}

export function isPriceRatio(value: PriceRatio | null | undefined): value is PriceRatio {
  return Boolean(value) && (value as PriceRatio).num > ZERO && (value as PriceRatio).den > ZERO;
}

/** -1, 0 or 1 as a is below, equal to or above b. */
export function compareRatio(a: PriceRatio, b: PriceRatio) {
  const left = a.num * b.den;
  const right = b.num * a.den;
  return left === right ? 0 : left > right ? 1 : -1;
}

/** Token B base units per token A base unit of one trade, or null when the trade does not match the pool. */
export function tradeRatioBPerA(pool: { tokenA: string; tokenB: string }, trade: { denomIn: string; amountIn: string; denomOut: string; amountOut: string } | null): PriceRatio | null {
  if (!trade) return null;
  const amountIn = positive(trade.amountIn);
  const amountOut = positive(trade.amountOut);
  if (amountIn === null || amountOut === null) return null;
  if (trade.denomIn === pool.tokenA && trade.denomOut === pool.tokenB) return { num: amountOut, den: amountIn };
  if (trade.denomIn === pool.tokenB && trade.denomOut === pool.tokenA) return { num: amountIn, den: amountOut };
  return null;
}

/**
 * A pool's price as of its last trade: the reserve ratio right after the swap
 * (swaps.reserve_a_after / reserve_b_after, constant product pools only), else
 * the swap's execution ratio for swaps indexed before those columns existed.
 * The execution ratio carries the pool fee and the swap's slippage, so it sits
 * above the pool price after a buy and below it after a sell.
 */
export function lastTradePoolRatio(
  pool: { tokenA: string; tokenB: string; poolType: string },
  trade: { denomIn: string; amountIn: string; denomOut: string; amountOut: string } | null,
  reservesAfter: { reserveA: string | null; reserveB: string | null } | null,
): PriceRatio | null {
  if (!trade) return null;
  if (pool.poolType === "constant_product" && reservesAfter) {
    const reserveA = positive(reservesAfter.reserveA);
    const reserveB = positive(reservesAfter.reserveB);
    if (reserveA !== null && reserveB !== null) return { num: reserveB, den: reserveA };
  }
  return tradeRatioBPerA(pool, trade);
}

type ReadablePool = PricingPool & { a: bigint; b: bigint; decimalsA: number; decimalsB: number; dust: boolean };

/** Known decimals, two distinct tokens and both reserves above zero, else null. */
function readable(pool: PricingPool): ReadablePool | null {
  if (pool.decimalsA === null || pool.decimalsB === null || pool.tokenA === pool.tokenB) return null;
  const a = positive(pool.reserveA);
  const b = positive(pool.reserveB);
  if (a === null || b === null) return null;
  let dust: boolean;
  try {
    dust = a < dustThreshold(pool.decimalsA) || b < dustThreshold(pool.decimalsB);
  } catch {
    return null;
  }
  return { ...pool, decimalsA: pool.decimalsA, decimalsB: pool.decimalsB, a, b, dust };
}

/**
 * Price of `token` in the pool's other token (other base units per token base
 * unit): the last trade, else the reserves of a constant product pool. Other
 * curves have no reserve price, so without a trade they price nothing.
 */
export function poolTokenPrice(pool: PricingPool, token: string): { ratio: PriceRatio; source: PriceSource } | null {
  const isA = pool.tokenA === token;
  if (!isA && pool.tokenB !== token) return null;
  const trade = pool.tradeBPerA;
  if (isPriceRatio(trade)) return { ratio: isA ? trade : { num: trade.den, den: trade.num }, source: "last_trade" };
  if (pool.poolType !== "constant_product") return null;
  const a = positive(pool.reserveA);
  const b = positive(pool.reserveB);
  if (a === null || b === null) return null;
  return { ratio: isA ? { num: b, den: a } : { num: a, den: b }, source: "spot" };
}

function poolOrder(id: string) {
  return DIGITS.test(id) ? BigInt(id) : null;
}

/** True when route a should be preferred over route b. */
function deeper(a: PriceRoute, b: PriceRoute) {
  if (a.tokenDepth !== b.tokenDepth) return a.tokenDepth > b.tokenDepth;
  if (a.poolIds.length !== b.poolIds.length) return a.poolIds.length < b.poolIds.length;
  if (a.qorCapacity !== b.qorCapacity) return a.qorCapacity > b.qorCapacity;
  const left = poolOrder(a.poolIds[0]);
  const right = poolOrder(b.poolIds[0]);
  if (left !== null && right !== null && left !== right) return left < right;
  return a.poolIds.join(",") < b.poolIds.join(",");
}

function best(routes: readonly PriceRoute[], includeThin: boolean) {
  let chosen: PriceRoute | null = null;
  for (const route of routes) {
    if (route.thin && !includeThin) continue;
    if (!chosen || deeper(route, chosen)) chosen = route;
  }
  return chosen;
}

function push(map: Map<string, PriceRoute[]>, token: string, route: PriceRoute) {
  const list = map.get(token);
  if (list) list.push(route);
  else map.set(token, [route]);
}

/**
 * The reference route of every token reachable from QOR in one or two hops.
 * `minQorCapacity` is in uqor. QOR itself is not in the map (it is the unit).
 *
 * Hubs: a two-hop route goes through a hub's best direct QOR pool, and only
 * when that pool is also the hub's own reference. A hub whose direct pool
 * loses to a deeper two-hop route is mispriced there, so nothing is valued
 * through it.
 */
export function tokenReferences(pools: readonly PricingPool[], minQorCapacity: bigint) {
  const usable = pools.flatMap((pool) => readable(pool) ?? []);
  const direct = new Map<string, PriceRoute[]>();
  for (const pool of usable) {
    const qorIsA = pool.tokenA === QOR_DENOM;
    if (!qorIsA && pool.tokenB !== QOR_DENOM) continue;
    const token = qorIsA ? pool.tokenB : pool.tokenA;
    const price = poolTokenPrice(pool, token);
    if (!price) continue;
    const qorCapacity = qorIsA ? pool.a : pool.b;
    push(direct, token, {
      poolIds: [pool.id],
      ratio: reduce(price.ratio),
      source: price.source,
      tokenDepth: qorIsA ? pool.b : pool.a,
      qorCapacity,
      thin: pool.dust || qorCapacity < minQorCapacity,
    });
  }
  const hubRoute = new Map([...direct].flatMap(([token, routes]) => {
    const route = best(routes, false);
    return route ? [[token, route] as const] : [];
  }));

  const hops = new Map<string, Array<PriceRoute & { hub: string }>>();
  for (const pool of usable) {
    if (pool.tokenA === QOR_DENOM || pool.tokenB === QOR_DENOM) continue;
    for (const [token, hub, tokenReserve, hubReserve] of [[pool.tokenA, pool.tokenB, pool.a, pool.b], [pool.tokenB, pool.tokenA, pool.b, pool.a]] as const) {
      const viaHub = hubRoute.get(hub);
      const price = poolTokenPrice(pool, token);
      if (!viaHub || !price) continue;
      // The hub's QOR pool holds viaHub.tokenDepth of the hub: that many hub units, counted in the token.
      const hubDepthInToken = (viaHub.tokenDepth * price.ratio.den) / price.ratio.num;
      const hubSideUqor = (hubReserve * viaHub.ratio.num) / viaHub.ratio.den;
      const qorCapacity = viaHub.qorCapacity < hubSideUqor ? viaHub.qorCapacity : hubSideUqor;
      const route = {
        hub,
        poolIds: [pool.id, ...viaHub.poolIds],
        ratio: reduce({ num: price.ratio.num * viaHub.ratio.num, den: price.ratio.den * viaHub.ratio.den }),
        source: price.source === "last_trade" && viaHub.source === "last_trade" ? "last_trade" as const : "spot" as const,
        tokenDepth: tokenReserve < hubDepthInToken ? tokenReserve : hubDepthInToken,
        qorCapacity,
        thin: pool.dust || qorCapacity < minQorCapacity,
      };
      const list = hops.get(token);
      if (list) list.push(route);
      else hops.set(token, [route]);
    }
  }

  const tokens = new Set([...direct.keys(), ...hops.keys()]);
  const firstPass = new Map<string, PriceRoute | null>();
  for (const token of tokens) firstPass.set(token, best([...(direct.get(token) ?? []), ...(hops.get(token) ?? [])], false));

  const references = new Map<string, TokenReference>();
  for (const token of tokens) {
    const trustedHops = (hops.get(token) ?? []).filter((route) => firstPass.get(route.hub) === hubRoute.get(route.hub));
    const routes = [...(direct.get(token) ?? []), ...trustedHops].map(({ poolIds, ratio, source, tokenDepth, qorCapacity, thin }) => ({ poolIds, ratio, source, tokenDepth, qorCapacity, thin }));
    const reference = best(routes, false);
    references.set(token, { reference, shown: reference ?? best(routes, true) });
  }
  return references;
}

/** uqor per base unit of `denom`: 1 for QOR, the reference route otherwise, or null. */
export function referenceRatio(references: Map<string, TokenReference>, denom: string): PriceRatio | null {
  if (denom === QOR_DENOM) return { num: ONE, den: ONE };
  return references.get(denom)?.reference?.ratio ?? null;
}

export type PoolPriceCheck = {
  /** The pool's price is more than PRICE_OUTLIER_FACTOR away from the reference prices of its tokens. */
  outlier: boolean;
  /** Token B base units per token A base unit implied by the reference prices, or null without both. */
  referenceBPerA: PriceRatio | null;
};

/**
 * Compares a pool's own price with the reference prices of its two tokens.
 * A pool that is part of either token's reference route is the market for
 * that token, so it is never judged against itself.
 */
export function poolPriceCheck(pool: PricingPool, references: Map<string, TokenReference>): PoolPriceCheck {
  const refA = referenceRatio(references, pool.tokenA);
  const refB = referenceRatio(references, pool.tokenB);
  if (!refA || !refB) return { outlier: false, referenceBPerA: null };
  const referenceBPerA = reduce({ num: refA.num * refB.den, den: refA.den * refB.num });
  const inRoute = [pool.tokenA, pool.tokenB].some((denom) => references.get(denom)?.reference?.poolIds.includes(pool.id));
  const own = poolTokenPrice(pool, pool.tokenA);
  if (inRoute || !own) return { outlier: false, referenceBPerA };
  const high = { num: referenceBPerA.num * PRICE_OUTLIER_FACTOR, den: referenceBPerA.den };
  const low = { num: referenceBPerA.num, den: referenceBPerA.den * PRICE_OUTLIER_FACTOR };
  return { outlier: compareRatio(own.ratio, high) > 0 || compareRatio(own.ratio, low) < 0, referenceBPerA };
}

/** QOR's minimum TVL (display QOR) as the smallest QOR capacity a reference route needs: half of it, in uqor. */
export function minQorCapacityUqor(minTvlQor: string | null, qorDecimals = 6) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(minTvlQor ?? "");
  if (!match || (match[2] ?? "").length > qorDecimals) return ZERO;
  const uqor = BigInt(match[1]) * BigInt(10) ** BigInt(qorDecimals) + BigInt((match[2] ?? "").padEnd(qorDecimals, "0") || "0");
  return uqor / BigInt(2);
}
