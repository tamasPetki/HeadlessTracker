// Stale-cache fallback policy. Regression for a real incident: a Bybit API key
// expired (retCode 33004) in June, and every get_holdings call until September
// silently returned the June snapshot as ok() with empty failures[] and
// warnings[] — because the orchestrator fell back to cache on ANY error, of ANY
// age. Now: only transient errors fall back, only to a snapshot younger than
// maxStaleMs, and the fallback is always surfaced as a warning.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AccountStore } from "../../src/accounts.ts";
import { Cache } from "../../src/cache.ts";
import { Orchestrator, type OrchestratorOptions } from "../../src/mcp/orchestrator.ts";
import { executeGetHoldings } from "../../src/mcp/tools/get_holdings.ts";
import type { ConnectorErrorKind } from "../../src/types.ts";
import { err, ok } from "../../src/types.ts";
import { StubConnector, StubVault, makeHolding } from "../helpers/stub-connector.ts";
import { initSentry } from "../../src/observability/sentry.ts";

let cache: Cache;
let accountStore: AccountStore;
let vault: StubVault;

beforeEach(() => {
  cache = new Cache({ dbPath: ":memory:" });
  accountStore = new AccountStore({ dbPath: ":memory:" });
  vault = new StubVault();
  initSentry(undefined);
  accountStore.upsert({ id: "bybit:UNIFIED", connectorId: "bybit", label: "B", createdAt: 1 });
  vault.set("bybit", "UNIFIED", { apiKey: "x" });
});

afterEach(() => {
  cache.close();
  accountStore.close();
});

// First call succeeds (populates cache), every later call fails with `kind`.
// Returns the orchestrator after the first call, with the cache entry expired.
async function primedThenFailing(
  kind: ConnectorErrorKind,
  extra: Partial<OrchestratorOptions> = {}
): Promise<{ orch: Orchestrator; stub: StubConnector }> {
  const stub = new StubConnector({
    id: "bybit",
    holdingsResult: (_ctx, i) =>
      i === 0
        ? ok([makeHolding({ accountId: "bybit:UNIFIED", symbol: "BTC" })])
        : err(kind, `simulated ${kind}`),
  });
  const orch = new Orchestrator({
    accountStore,
    cache,
    vault: vault as never,
    connectorOverrides: { bybit: stub },
    retryBackoffMs: 0,
    ...extra,
  });
  const first = await orch.getHoldings(undefined);
  expect(first.data).toHaveLength(1);
  // Expire the TTL but keep the row (TTL expiry != invalidate()).
  cache.set("bybit", "bybit:UNIFIED:holdings", first.data, 0);
  const t = Date.now();
  while (Date.now() - t < 3) { /* let the clock pass the TTL / maxStaleMs */ }
  return { orch, stub };
}

describe("stale-cache fallback", () => {
  test("REGRESSION: auth_failed never falls back to cache, surfaces as a failure", async () => {
    const { orch, stub } = await primedThenFailing("auth_failed");
    const res = await orch.getHoldings(undefined);
    expect(stub.callCount.holdings).toBe(2);
    expect(res.data).toHaveLength(0);
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]!.error).toStartWith("auth_failed:");
    expect(res.warnings).toHaveLength(0);
  });

  for (const kind of ["schema_mismatch", "not_found", "unknown"] as const) {
    test(`${kind} never falls back to cache`, async () => {
      const { orch } = await primedThenFailing(kind);
      const res = await orch.getHoldings(undefined);
      expect(res.data).toHaveLength(0);
      expect(res.failures[0]!.error).toStartWith(`${kind}:`);
    });
  }

  for (const kind of ["rate_limited", "network_error", "network_timeout", "upstream_error"] as const) {
    test(`${kind} + recent snapshot → serves cache AND warns`, async () => {
      const { orch } = await primedThenFailing(kind);
      const res = await orch.getHoldings(undefined);
      expect(res.data).toHaveLength(1);
      expect(res.data[0]!.symbol).toBe("BTC");
      expect(res.failures).toHaveLength(0);
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain("bybit:UNIFIED");
      expect(res.warnings[0]).toContain(kind);
      expect(res.warnings[0]).toContain("showing cached data from");
    });
  }

  test("transient error but snapshot older than maxStaleMs → failure, no stale data", async () => {
    const { orch } = await primedThenFailing("rate_limited", { maxStaleMs: 1 });
    const res = await orch.getHoldings(undefined);
    expect(res.data).toHaveLength(0);
    expect(res.failures[0]!.error).toStartWith("rate_limited:");
    expect(res.warnings).toHaveLength(0);
  });

  test("a healthy fetch produces no warnings", async () => {
    const orch = new Orchestrator({
      accountStore,
      cache,
      vault: vault as never,
      connectorOverrides: { bybit: new StubConnector({ id: "bybit", holdingsResult: ok([]) }) },
    });
    const res = await orch.getHoldings(undefined);
    expect(res.warnings).toEqual([]);
  });

  test("get_holdings tool surfaces the stale-fallback warning to the caller", async () => {
    const { orch } = await primedThenFailing("network_error");
    const out = await executeGetHoldings({}, orch);
    expect(out.holdings).toHaveLength(1);
    expect(out.warnings.some((w) => w.includes("showing cached data from"))).toBe(true);
  });
});
