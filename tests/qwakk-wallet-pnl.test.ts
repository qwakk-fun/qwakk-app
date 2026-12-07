import assert from "node:assert/strict";
import test from "node:test";

import { walletPnl, type SqlQuery } from "../indexer/wallet-pnl";

const QOR = "uqor";
const FETH = "erc20:0x02292293c13880a26242690eb70a0e42b8e91c28";
const FUSD = "erc20:0x97143b771d34ddb9130b807b135ae675a5a963ca";
const NEW = "erc20:0xnewtoken";
const ADDRESS = "qor1nz8qhn0ygmg4jwnt9gceel4f20xzzzxgpssw8x";

type PoolRow = { id: string; token_a: string; token_b: string; reserve_a: string; reserve_b: string };

/** Live Diana pools 1, 2 and 3, plus a fETH pool for a token that has no QOR price. */
const POOLS: PoolRow[] = [
  { id: "1", token_a: FETH, token_b: QOR, reserve_a: "4357462924471", reserve_b: "5979604189375" },
  { id: "2", token_a: FUSD, token_b: QOR, reserve_a: "213799685", reserve_b: "45533143685" },
  { id: "3", token_a: FETH, token_b: FUSD, reserve_a: "68452607103215782", reserve_b: "839503173" },
  { id: "8", token_a: FETH, token_b: NEW, reserve_a: "1000000000000000", reserve_b: "10000000000" },
];
const DECIMALS: Record<string, number> = { [QOR]: 6, [FETH]: 18, [FUSD]: 6, [NEW]: 6 };

/** Answers each walletPnl query by its shape. Past price lookups always answer with pool 1 as it is now. */
function fakeDb(swaps: Array<{ denom_in: string; amount_in: string; denom_out: string; amount_out: string }>) {
  const query = (async (text: string, params?: unknown[]) => {
    if (text.includes("WHERE sender = $1")) {
      return { rows: swaps.map((swap, index) => ({ ...swap, executed_at: `2026-11-2${index} 10:00:00+00` })) };
    }
    if (text.includes("FROM pools p")) {
      return { rows: POOLS.map((pool) => ({
        ...pool, pool_type: "constant_product", decimals_a: DECIMALS[pool.token_a], decimals_b: DECIMALS[pool.token_b],
        denom_in: null, amount_in: null, denom_out: null, amount_out: null,
      })) };
    }
    if (text.includes("first_events")) return { rows: [{ height: "1", executed_at: new Date("2026-11-01T00:00:00Z") }] };
    if (text.includes("FROM tokens")) return { rows: Object.entries(DECIMALS).map(([denom, decimals]) => ({ denom, symbol: denom, decimals })) };
    if (text.includes("unnest($1::bigint[], $2::text[])")) {
      const [ids, times] = params as [string[], string[]];
      return { rows: ids.map((poolId, index) => {
        const pool = POOLS.find((entry) => entry.id === poolId)!;
        return { pool_id: poolId, at: times[index], denom_in: null, amount_in: null, denom_out: null, amount_out: null, reserve_a: pool.reserve_a, reserve_b: pool.reserve_b, snapshot_newer: true };
      }) };
    }
    throw new Error(`unexpected query: ${text.slice(0, 60)}`);
  }) as SqlQuery;
  return query;
}

test("past swaps out of fETH are never valued at the imbalanced fETH/QOR pool", async () => {
  // Buy 0.0004 fETH for 1000 QOR, then sell 0.0001 fETH three times for a token with no QOR price.
  const swaps = [
    { denom_in: QOR, amount_in: "1000000000", denom_out: FETH, amount_out: "400000000000000" },
    ...Array.from({ length: 3 }, () => ({ denom_in: FETH, amount_in: "100000000000000", denom_out: NEW, amount_out: "1000000" })),
  ];
  const report = await walletPnl(ADDRESS, {
    query: fakeDb(swaps),
    getState: async () => undefined,
    bankBalances: async () => new Map([[FETH, "100000000000000"], [NEW, "3000000"]]),
  });
  const feth = report.tokens.find((token) => token.denom === FETH)!;
  const fresh = report.tokens.find((token) => token.denom === NEW)!;

  // Pool 1 would have valued each 0.0001 fETH at its whole 5,979,604 QOR: about +17.9M QOR realized.
  assert.equal(feth.realizedPnlUqor, "0", "proceeds unknown, nothing booked");
  assert.equal(feth.realizedUnknownAmount, "300000000000000");
  assert.equal(fresh.costBasisUqor, "0", "bought at an unknown value");
  assert.equal(fresh.unknownCostAmount, "3000000");
  assert.equal(report.totals.realizedPnlUqor, "0");

  // Today's value of the remaining 0.0001 fETH comes from the deep route, about 261 QOR.
  assert.deepEqual(feth.price?.route, ["3", "2"]);
  assert.equal(feth.price?.lowLiquidity, false);
  const value = BigInt(feth.valueUqor as string);
  assert.ok(value > BigInt(200_000_000) && value < BigInt(300_000_000), `value ${value}`);
  assert.equal(feth.costBasisUqor, "250000000", "the 1000 QOR buy keeps its exact cost, a quarter of it still held");
  assert.equal(fresh.valueUqor, null, "the new token has no route");
});
