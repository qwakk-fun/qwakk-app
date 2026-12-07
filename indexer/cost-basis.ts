/**
 * Per-token cost basis and profit and loss of one wallet, valued in QOR.
 *
 * Method: average cost, replayed over the wallet's indexed swaps in chain
 * order. Every amount is an integer in base units and every QOR value is an
 * integer in uqor (BigInt), so totals are exact sums. Prices are exact
 * rationals (uqor per base unit) and a value is truncated to whole uqor only
 * once, where it is computed.
 *
 * Rules:
 * - A swap with QOR on one side is valued by its QOR side, exactly.
 * - A swap between two other tokens is valued in QOR through one side's QOR
 *   pool price at swap time: the deeper pool on its scarce side when both are
 *   known (swapValueUqor), else the input token's, else the output token's.
 *   Without either the swap's value is unknown: the bought side gets unknown
 *   cost and the sold side gets unknown proceeds. Nothing is guessed.
 * - Buying adds to the position. When the value is unknown the bought units
 *   go into a separate unknown-cost bucket instead of the average.
 * - Selling takes from the known-cost and unknown-cost buckets in proportion
 *   (average cost over the whole position). Realized PnL is only booked on
 *   the known-cost part with known proceeds. Units sold beyond the position
 *   (bought before indexed history, received by transfer, faucet or LP
 *   withdrawal) have no cost basis and book nothing.
 * - Holdings are reconciled against the live bank balance: units held beyond
 *   the swap position have unknown cost; when less is held than the swap
 *   position (sent away or added to a pool), the held amount keeps the
 *   position's known/unknown proportion and average cost, and the difference
 *   is reported as untracked outflow, never as a sale.
 * - QOR itself is the unit of account, so it has no position of its own.
 */

import { dustThreshold, liquidityStatus, poolTvlInQuote, spotPriceInQuote } from "./market-math";

export const QOR_DENOM = "uqor";
export const QOR_DECIMALS = 6;

/** Exact price: `num` uqor per `den` base units of the token. Both positive. */
export type Ratio = { num: bigint; den: bigint };

/** Reserves of the QOR pool a past price came from, at that time, base units. */
export type PoolDepth = { tokenReserve: bigint; qorReserve: bigint };

export type CostBasisSwap = {
  denomIn: string;
  amountIn: string;
  denomOut: string;
  amountOut: string;
  /** QOR price of denomIn at swap time, only needed when neither side is QOR. */
  priceIn?: Ratio | null;
  /** QOR price of denomOut at swap time, only needed when neither side is QOR. */
  priceOut?: Ratio | null;
  /** Reserves of the pools behind priceIn and priceOut at swap time, when known. */
  depthIn?: PoolDepth | null;
  depthOut?: PoolDepth | null;
};

export type LedgerEntry = {
  denom: string;
  /** Base units received and sent through swaps. */
  bought: bigint;
  sold: bigint;
  buys: number;
  sells: number;
  /** Open swap position with known cost, and its cost in uqor. */
  knownQty: bigint;
  knownCost: bigint;
  /** Open swap position bought at an unknown QOR value. */
  unknownQty: bigint;
  /** Realized PnL in uqor, booked on known cost and known proceeds only. */
  realizedPnl: bigint;
  /** Base units sold whose PnL was booked. */
  realizedQty: bigint;
  /** Base units sold whose cost or proceeds are unknown (no PnL booked). */
  realizedUnknownQty: bigint;
};

const ZERO = BigInt(0);
const TEN = BigInt(10);
const DIGITS = /^\d+$/;

function amount(value: string) {
  if (!DIGITS.test(value)) throw new Error("Amounts must be non-negative integers");
  return BigInt(value);
}

export function isRatio(value: Ratio | null | undefined): value is Ratio {
  return Boolean(value) && (value as Ratio).num > ZERO && (value as Ratio).den > ZERO;
}

/** Base units times a QOR price, truncated to whole uqor. */
export function valueInUqor(baseUnits: bigint, price: Ratio) {
  return (baseUnits * price.num) / price.den;
}

/**
 * QOR price of `denom` from one trade or one reserve pair of a QOR pool:
 * the uqor side over the token side. Null when the pair is not token/QOR or a
 * side is zero.
 */
export function qorRatio(denom: string, sides: Array<{ denom: string; amount: string | null }>): Ratio | null {
  if (denom === QOR_DENOM) return null;
  const qor = sides.find((side) => side.denom === QOR_DENOM);
  const token = sides.find((side) => side.denom === denom);
  if (!qor || !token || !DIGITS.test(qor.amount ?? "") || !DIGITS.test(token.amount ?? "")) return null;
  const ratio = { num: BigInt(qor.amount as string), den: BigInt(token.amount as string) };
  return isRatio(ratio) ? ratio : null;
}

function entryFor(ledger: Map<string, LedgerEntry>, denom: string) {
  let entry = ledger.get(denom);
  if (!entry) {
    entry = { denom, bought: ZERO, sold: ZERO, buys: 0, sells: 0, knownQty: ZERO, knownCost: ZERO, unknownQty: ZERO, realizedPnl: ZERO, realizedQty: ZERO, realizedUnknownQty: ZERO };
    ledger.set(denom, entry);
  }
  return entry;
}

function applyBuy(entry: LedgerEntry, quantity: bigint, cost: bigint | null) {
  entry.bought += quantity;
  entry.buys += 1;
  if (cost === null) entry.unknownQty += quantity;
  else {
    entry.knownQty += quantity;
    entry.knownCost += cost;
  }
}

function applySell(entry: LedgerEntry, quantity: bigint, proceeds: bigint | null) {
  entry.sold += quantity;
  entry.sells += 1;
  const position = entry.knownQty + entry.unknownQty;
  const covered = quantity < position ? quantity : position;
  // Proportional split; a full exit takes exactly the whole known bucket.
  const fromKnown = position > ZERO ? (covered * entry.knownQty) / position : ZERO;
  const fromUnknown = covered - fromKnown;
  const costRemoved = entry.knownQty > ZERO ? (entry.knownCost * fromKnown) / entry.knownQty : ZERO;
  entry.knownQty -= fromKnown;
  entry.knownCost -= costRemoved;
  entry.unknownQty -= fromUnknown;
  if (fromKnown > ZERO && proceeds !== null) {
    entry.realizedPnl += (proceeds * fromKnown) / quantity - costRemoved;
    entry.realizedQty += fromKnown;
  } else {
    entry.realizedUnknownQty += fromKnown;
  }
  entry.realizedUnknownQty += quantity - covered + fromUnknown;
}

function capped(value: bigint, depth: PoolDepth | null | undefined) {
  return depth && depth.qorReserve < value ? depth.qorReserve : value;
}

/**
 * QOR value of a swap: its QOR side, else one side at its swap-time QOR
 * price, never above the QOR that side's pool held then.
 *
 * With both sides priced and both pools' reserves known, the side whose pool
 * was deeper on its scarce side wins: each pool's token reserve is valued at
 * the price the OTHER side implies (the swap itself is the exchange rate), and
 * the smaller of that and its QOR reserve is its depth. A pool holding a crumb
 * of the token against a lot of QOR is shallow under that test, so its price
 * cannot set the value of a swap made elsewhere. Otherwise the input side
 * comes first, as before.
 */
export function swapValueUqor(swap: CostBasisSwap): bigint | null {
  if (swap.denomIn === QOR_DENOM) return amount(swap.amountIn);
  if (swap.denomOut === QOR_DENOM) return amount(swap.amountOut);
  const amountIn = amount(swap.amountIn);
  const amountOut = amount(swap.amountOut);
  const valueIn = isRatio(swap.priceIn) ? valueInUqor(amountIn, swap.priceIn) : null;
  const valueOut = isRatio(swap.priceOut) ? valueInUqor(amountOut, swap.priceOut) : null;
  if (valueIn !== null && valueOut !== null && swap.depthIn && swap.depthOut && amountIn > ZERO && amountOut > ZERO) {
    const scarce = (depth: PoolDepth, impliedValue: bigint, traded: bigint) => {
      const tokenSide = (depth.tokenReserve * impliedValue) / traded;
      return tokenSide < depth.qorReserve ? tokenSide : depth.qorReserve;
    };
    const depthIn = scarce(swap.depthIn, valueOut, amountIn);
    const depthOut = scarce(swap.depthOut, valueIn, amountOut);
    return depthOut > depthIn ? capped(valueOut, swap.depthOut) : capped(valueIn, swap.depthIn);
  }
  if (valueIn !== null) return capped(valueIn, swap.depthIn);
  if (valueOut !== null) return capped(valueOut, swap.depthOut);
  return null;
}

/** Replays swaps (oldest first) into one ledger entry per non-QOR token. */
export function buildLedger(swaps: CostBasisSwap[]) {
  const ledger = new Map<string, LedgerEntry>();
  for (const swap of swaps) {
    if (swap.denomIn === swap.denomOut) continue;
    const amountIn = amount(swap.amountIn);
    const amountOut = amount(swap.amountOut);
    if (amountIn === ZERO || amountOut === ZERO) continue;
    const value = swapValueUqor(swap);
    if (swap.denomIn !== QOR_DENOM) applySell(entryFor(ledger, swap.denomIn), amountIn, value);
    if (swap.denomOut !== QOR_DENOM) applyBuy(entryFor(ledger, swap.denomOut), amountOut, value);
  }
  return ledger;
}

/** A signed scaled integer as a plain decimal string, without trailing zeros. */
export function formatScaled(value: bigint, scale: number) {
  const negative = value < ZERO;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale ? digits.slice(digits.length - scale).replace(/0+$/, "") : "";
  const text = fraction ? `${whole}.${fraction}` : whole;
  return negative && text !== "0" ? `-${text}` : text;
}

/** Price digits kept for per-token QOR prices and average costs. */
export const PRICE_DIGITS = 18;

/** QOR per one whole token for a uqor-per-base-unit ratio, truncated. Null without decimals. */
export function qorPerToken(num: bigint, den: bigint, decimals: number | null) {
  if (decimals === null || den <= ZERO) return null;
  return formatScaled((num * TEN ** BigInt(decimals + PRICE_DIGITS)) / (den * TEN ** BigInt(QOR_DECIMALS)), PRICE_DIGITS);
}

/** pnl / cost in percent, 2 decimals, truncated toward zero. Null when cost is zero. */
export function pnlPercent(pnl: bigint, cost: bigint) {
  if (cost <= ZERO) return null;
  return formatScaled((pnl * BigInt(10_000)) / cost, 2);
}

export type TokenPrice = {
  ratio: Ratio;
  /** First pool of the route. */
  poolId: string;
  /** Every pool from the token to QOR (indexer/token-pricing.ts). Defaults to [poolId]. */
  route?: string[];
  source: "last_trade" | "spot";
  lowLiquidity: boolean;
  /** The most uqor the route can pay out: no holding is valued above it. Null or absent: no cap. */
  maxValueUqor?: bigint | null;
};

export type TokenMeta = { symbol: string | null; decimals: number | null };

export type CostCoverage = "complete" | "partial" | "none";

export type TokenPnl = {
  denom: string;
  symbol: string | null;
  decimals: number | null;
  /** Live bank balance, base units. */
  held: string;
  bought: string;
  sold: string;
  buys: number;
  sells: number;
  /** Held base units with a known cost, their cost in uqor and the average cost (QOR per token). */
  costBasisAmount: string;
  costBasisUqor: string;
  averageCostQor: string | null;
  /** Held base units without a known cost: never part of PnL. */
  unknownCostAmount: string;
  /** Swap position no longer in the wallet (sent away, added to a pool, paid as a fee). Not a sale. */
  untrackedOutflowAmount: string;
  /**
   * The current QOR price, for display. With lowLiquidity true it comes from a pool the markets
   * page flags as low liquidity and is NOT used: valueUqor and unrealizedPnlUqor are null.
   */
  price: {
    qorPerToken: string | null;
    poolId: string;
    route: string[];
    source: "last_trade" | "spot";
    lowLiquidity: boolean;
    /** No holding of this token is valued above this many uqor (what its price route can pay out). */
    maxValueUqor: string | null;
  } | null;
  /** Whole held balance at the current price, capped at price.maxValueUqor, uqor. Null without a usable price. */
  valueUqor: string | null;
  /** True when valueUqor was capped at price.maxValueUqor. */
  valueCapped: boolean;
  /** Value minus cost of the known-cost part only, uqor. Null without a price or known-cost holdings. */
  unrealizedPnlUqor: string | null;
  unrealizedPnlPercent: string | null;
  realizedPnlUqor: string;
  /** Sold base units whose PnL could not be booked (unknown cost or unknown proceeds). */
  realizedUnknownAmount: string;
  costCoverage: CostCoverage;
  dust: boolean;
};

export type PnlTotals = {
  /** Sum over priced tokens. */
  valueUqor: string;
  /** Cost of the known-cost holdings of priced tokens; the base of the unrealized percent. */
  costBasisUqor: string;
  unrealizedPnlUqor: string;
  unrealizedPnlPercent: string | null;
  realizedPnlUqor: string;
  /** Tokens held without a usable current QOR price (none, unknown decimals or a low-liquidity pool); not in the totals. */
  unpricedTokens: number;
  /**
   * complete: every holding and every sale has a known cost and every holding is priced.
   * partial: some of it is known. none: nothing has a known cost (including an empty wallet).
   */
  coverage: CostCoverage;
};

function coverageOf(knownHeld: bigint, unknownHeld: bigint, realizedQty: bigint, realizedUnknown: bigint): CostCoverage {
  if (unknownHeld === ZERO && realizedUnknown === ZERO) return "complete";
  if (knownHeld > ZERO || realizedQty > ZERO) return "partial";
  return "none";
}

/**
 * Values the ledger against live balances and current prices. `balances`
 * maps denom to held base units; QOR and zero balances without swap history
 * are skipped. Tokens are sorted by value, largest first, unpriced last.
 */
export function valuePortfolio(input: {
  ledger: Map<string, LedgerEntry>;
  balances: Map<string, string>;
  prices: Map<string, TokenPrice>;
  meta: Map<string, TokenMeta>;
}) {
  const denoms = new Set<string>(input.ledger.keys());
  for (const [denom, held] of input.balances) if (DIGITS.test(held) && BigInt(held) > ZERO) denoms.add(denom);
  denoms.delete(QOR_DENOM);

  const rows: Array<{ token: TokenPnl; value: bigint | null }> = [];
  let totalValue = ZERO;
  let totalCost = ZERO;
  let totalUnrealized = ZERO;
  let totalRealized = ZERO;
  let unpricedTokens = 0;
  let coverage: CostCoverage = "complete";
  let anyKnown = false;

  for (const denom of denoms) {
    const entry = input.ledger.get(denom) ?? entryFor(new Map(), denom);
    const balance = input.balances.get(denom) ?? "0";
    const held = DIGITS.test(balance) ? BigInt(balance) : ZERO;
    const meta = input.meta.get(denom) ?? { symbol: null, decimals: null };
    const tracked = entry.knownQty + entry.unknownQty;

    let knownHeld: bigint;
    let knownCost: bigint;
    let untrackedOutflow = ZERO;
    if (held >= tracked) {
      knownHeld = entry.knownQty;
      knownCost = entry.knownCost;
    } else {
      untrackedOutflow = tracked - held;
      knownHeld = (held * entry.knownQty) / tracked;
      knownCost = entry.knownQty > ZERO ? (entry.knownCost * knownHeld) / entry.knownQty : ZERO;
    }
    const unknownHeld = held - knownHeld;

    // Same rules as the markets page: a token without known decimals is unpriced, and a
    // low-liquidity pool's price is shown (price.lowLiquidity) but never used to value anything.
    const shown = meta.decimals === null ? undefined : input.prices.get(denom);
    const price = shown && !shown.lowLiquidity ? shown : undefined;
    const marked = price && held > ZERO ? valueInUqor(held, price.ratio) : price ? ZERO : null;
    const cap = price?.maxValueUqor ?? null;
    const valueCapped = marked !== null && cap !== null && marked > cap;
    const value = valueCapped ? cap : marked;
    // A capped value is shared out pro rata, so the known-cost part never reads above the cap either.
    const knownValue = !price ? null : valueCapped ? ((value as bigint) * knownHeld) / held : valueInUqor(knownHeld, price.ratio);
    const unrealized = knownValue !== null && knownHeld > ZERO ? knownValue - knownCost : null;
    const tokenCoverage = coverageOf(knownHeld, unknownHeld, entry.realizedQty, entry.realizedUnknownQty);

    if (held > ZERO && !price) unpricedTokens += 1;
    if (value !== null) totalValue += value;
    if (unrealized !== null) {
      totalUnrealized += unrealized;
      totalCost += knownCost;
    }
    totalRealized += entry.realizedPnl;
    if (tokenCoverage !== "complete") coverage = "partial";
    if (knownHeld > ZERO || entry.realizedQty > ZERO) anyKnown = true;

    rows.push({ value, token: {
      denom,
      symbol: meta.symbol,
      decimals: meta.decimals,
      held: held.toString(),
      bought: entry.bought.toString(),
      sold: entry.sold.toString(),
      buys: entry.buys,
      sells: entry.sells,
      costBasisAmount: knownHeld.toString(),
      costBasisUqor: knownCost.toString(),
      averageCostQor: knownHeld > ZERO ? qorPerToken(knownCost, knownHeld, meta.decimals) : null,
      unknownCostAmount: unknownHeld.toString(),
      untrackedOutflowAmount: untrackedOutflow.toString(),
      price: shown ? {
        qorPerToken: qorPerToken(shown.ratio.num, shown.ratio.den, meta.decimals),
        poolId: shown.poolId,
        route: shown.route ?? [shown.poolId],
        source: shown.source,
        lowLiquidity: shown.lowLiquidity,
        maxValueUqor: shown.maxValueUqor === null || shown.maxValueUqor === undefined ? null : shown.maxValueUqor.toString(),
      } : null,
      valueUqor: value === null ? null : value.toString(),
      valueCapped,
      unrealizedPnlUqor: unrealized === null ? null : unrealized.toString(),
      unrealizedPnlPercent: unrealized === null ? null : pnlPercent(unrealized, knownCost),
      realizedPnlUqor: entry.realizedPnl.toString(),
      realizedUnknownAmount: entry.realizedUnknownQty.toString(),
      costCoverage: tokenCoverage,
      dust: held > ZERO && meta.decimals !== null && held < dustThreshold(meta.decimals),
    } });
  }

  if (unpricedTokens > 0) coverage = "partial";
  // Nothing with a known cost (or nothing at all): there is no PnL to show.
  if (!anyKnown) coverage = "none";

  rows.sort((a, b) => {
    if (a.value === b.value) return a.token.denom.localeCompare(b.token.denom);
    if (a.value === null || b.value === null) return a.value === null ? 1 : -1;
    return a.value > b.value ? -1 : 1;
  });

  const totals: PnlTotals = {
    valueUqor: totalValue.toString(),
    costBasisUqor: totalCost.toString(),
    unrealizedPnlUqor: totalUnrealized.toString(),
    unrealizedPnlPercent: pnlPercent(totalUnrealized, totalCost),
    realizedPnlUqor: totalRealized.toString(),
    unpricedTokens,
    coverage,
  };
  return { tokens: rows.map((row) => row.token), totals };
}

export type QorPoolRow = {
  id: string;
  tokenA: string;
  tokenB: string;
  reserveA: string | null;
  reserveB: string | null;
  /** The markets page's low-liquidity flag for the pool's latest reserves. */
  lowLiquidity?: boolean;
};

/**
 * The QOR pool that prices each token at past swaps: among the pools pairing
 * it with QOR, a pool that is not low liquidity first, then the one holding
 * the most of the token in its latest snapshot (lowest id on a tie). Depth is
 * counted in the token, not in QOR, so a pool holding a crumb of the token
 * against a lot of QOR never wins on its QOR (indexer/token-pricing.ts).
 * Pools without a snapshot count as empty.
 */
export function chooseQorPools(pools: QorPoolRow[]) {
  const chosen = new Map<string, { pool: QorPoolRow; tokenReserve: bigint }>();
  const better = (pool: QorPoolRow, tokenReserve: bigint, current: { pool: QorPoolRow; tokenReserve: bigint }) => {
    const healthy = pool.lowLiquidity !== true;
    const currentHealthy = current.pool.lowLiquidity !== true;
    if (healthy !== currentHealthy) return healthy;
    if (tokenReserve !== current.tokenReserve) return tokenReserve > current.tokenReserve;
    return Number(pool.id) < Number(current.pool.id);
  };
  for (const pool of pools) {
    const qorSide = pool.tokenA === QOR_DENOM ? "a" : pool.tokenB === QOR_DENOM ? "b" : null;
    if (!qorSide || pool.tokenA === pool.tokenB) continue;
    const token = qorSide === "a" ? pool.tokenB : pool.tokenA;
    const raw = qorSide === "a" ? pool.reserveB : pool.reserveA;
    const tokenReserve = DIGITS.test(raw ?? "") ? BigInt(raw as string) : ZERO;
    const current = chosen.get(token);
    if (!current || better(pool, tokenReserve, current)) {
      chosen.set(token, { pool, tokenReserve });
    }
  }
  return new Map([...chosen].map(([token, { pool }]) => [token, pool]));
}

export type TradeRow = { denomIn: string; amountIn: string; denomOut: string; amountOut: string };
export type ReservesRow = { tokenA: string; tokenB: string; reserveA: string | null; reserveB: string | null };

/** QOR price of `denom` from a trade in its QOR pool. */
export function ratioFromTrade(denom: string, trade: TradeRow | null) {
  return trade ? qorRatio(denom, [{ denom: trade.denomIn, amount: trade.amountIn }, { denom: trade.denomOut, amount: trade.amountOut }]) : null;
}

/** QOR price of `denom` from its QOR pool's reserves (spot). */
export function ratioFromReserves(denom: string, reserves: ReservesRow | null) {
  return reserves ? qorRatio(denom, [{ denom: reserves.tokenA, amount: reserves.reserveA }, { denom: reserves.tokenB, amount: reserves.reserveB }]) : null;
}

/**
 * QOR price of `denom` at a past swap: the newer of the pool's last trade and
 * its last reserve snapshot at or before that time, else whichever exists.
 * `poolUsable` says the pool was not low liquidity at that time (judged on that
 * snapshot's reserves); when it was, or when no snapshot can tell, the price is
 * unknown rather than taken from a dust pool.
 */
export function historicalRatio(denom: string, trade: TradeRow | null, reserves: ReservesRow | null, snapshotIsNewer: boolean, poolUsable: boolean) {
  if (!poolUsable) return null;
  const fromTrade = ratioFromTrade(denom, trade);
  const fromReserves = ratioFromReserves(denom, reserves);
  return snapshotIsNewer ? fromReserves ?? fromTrade : fromTrade ?? fromReserves;
}

export type HistoryInput = {
  /** First block of indexing, recorded when the database started (absent on older databases). */
  startHeight: number | null;
  /** Earliest stored swap or liquidity event. */
  earliestEventHeight: number | null;
  earliestEventTime: string | null;
  /** indexer_state pruned_gap, "from-to". */
  prunedGap: string | null;
  indexedHeight: number | null;
};

/**
 * Where the wallet's indexed history starts. Older databases did not record
 * their start, so the earliest stored event stands in: every block from it on
 * is indexed, so the claim is conservative.
 */
export function historyWindow(input: HistoryInput) {
  const fromHeight = input.startHeight ?? input.earliestEventHeight;
  const gap = /^(\d+)-(\d+)$/.exec(input.prunedGap ?? "");
  return {
    fromHeight,
    fromTime: input.earliestEventTime,
    source: input.startHeight !== null ? "indexer_start" as const : input.earliestEventHeight !== null ? "earliest_event" as const : null,
    indexedHeight: input.indexedHeight,
    gap: gap ? { fromHeight: Number(gap[1]), toHeight: Number(gap[2]) } : null,
  };
}

export type QorPoolState = ReservesRow & { poolType: string; decimalsA: number | null; decimalsB: number | null; minTvl: string | null };

/**
 * The markets page's low-liquidity rule for a QOR pool at given reserves
 * (indexer/market-math.ts liquidityStatus, QOR as the quote): unknown
 * decimals, an empty or dust side, or a TVL under QOR's minimum. Anything it
 * cannot read counts as low liquidity.
 */
export function qorPoolLowLiquidity(pool: QorPoolState) {
  if (pool.decimalsA === null || pool.decimalsB === null) return true;
  if (pool.tokenA !== QOR_DENOM && pool.tokenB !== QOR_DENOM) return true;
  try {
    const reserves = {
      poolType: pool.poolType,
      reserveA: pool.reserveA ?? "0",
      reserveB: pool.reserveB ?? "0",
      decimalsA: pool.decimalsA,
      decimalsB: pool.decimalsB,
      quoteSide: pool.tokenA === QOR_DENOM ? "a" as const : "b" as const,
    };
    const tvl = poolTvlInQuote(reserves, spotPriceInQuote(reserves));
    return liquidityStatus(reserves, tvl, pool.minTvl).lowLiquidity;
  } catch {
    return true;
  }
}
