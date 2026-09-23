// Tests for the in-house Bybit V5 signed-fetch client that replaced the
// `bybit-api` SDK. The SDK call path was previously untestable without heavy
// module mocking (see bybit.test.ts header); a fetch-based client lets us pin
// the exact request the connector commits to, plus the full response parse.

import { afterEach, describe, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { BybitRestClient } from "../../src/connectors/bybit-rest.ts";
import { BybitConnector } from "../../src/connectors/bybit.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Replace fetch with a recorder that returns `body` for every call.
function mockFetch(body: unknown, ok = true, status = 200) {
  const calls: Array<{ url: string; init: { headers: Record<string, string> } }> = [];
  globalThis.fetch = mock(async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as { headers: Record<string, string> } });
    return {
      ok,
      status,
      statusText: ok ? "OK" : "ERR",
      json: async () => body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return calls;
}

describe("BybitRestClient.serializeParams", () => {
  test("insertion order, URI-encoded values, omits undefined/null", () => {
    expect(
      BybitRestClient.serializeParams({ accountType: "UNIFIED", startTime: undefined, limit: 50 })
    ).toBe("accountType=UNIFIED&limit=50");
    expect(BybitRestClient.serializeParams({ a: "x y", b: 1 })).toBe("a=x%20y&b=1");
    expect(BybitRestClient.serializeParams({ a: "x", b: null })).toBe("a=x");
  });
});

describe("BybitRestClient.sign", () => {
  test("HMAC-SHA256 hex over timestamp+key+recvWindow+query, in that order", () => {
    const expected = createHmac("sha256", "secret")
      .update("1700000000000" + "k" + "5000" + "accountType=UNIFIED")
      .digest("hex");
    expect(BybitRestClient.sign("secret", "1700000000000", "k", "5000", "accountType=UNIFIED")).toBe(expected);
  });
});

describe("BybitRestClient request shape", () => {
  test("getWalletBalance signs exactly what it sends, with the documented V5 headers", async () => {
    const calls = mockFetch({ retCode: 0, retMsg: "OK", result: { list: [] } });
    const client = new BybitRestClient({ key: "mykey", secret: "mysecret" });
    const resp = await client.getWalletBalance({ accountType: "UNIFIED" });

    expect(resp.retCode).toBe(0);
    expect(calls.length).toBe(1);
    const { url, init } = calls[0]!;
    expect(url).toBe("https://api.bybit.com/v5/account/wallet-balance?accountType=UNIFIED");

    const h = init.headers;
    expect(h["X-BAPI-API-KEY"]).toBe("mykey");
    expect(h["X-BAPI-RECV-WINDOW"]).toBe("5000");
    expect(h["X-BAPI-SIGN-TYPE"]).toBe("2");
    expect(typeof h["X-BAPI-TIMESTAMP"]).toBe("string");

    // The sign must match an independent recomputation over the SAME query the
    // URL carries, using the SAME timestamp the client stamped.
    const expectedSign = createHmac("sha256", "mysecret")
      .update(h["X-BAPI-TIMESTAMP"]! + "mykey" + "5000" + "accountType=UNIFIED")
      .digest("hex");
    expect(h["X-BAPI-SIGN"]).toBe(expectedSign);
  });

  test("getTransactionLog omits undefined startTime from URL and signature", async () => {
    const calls = mockFetch({ retCode: 0, retMsg: "OK", result: { list: [] } });
    const client = new BybitRestClient({ key: "k", secret: "s" });
    await client.getTransactionLog({ accountType: "UNIFIED", startTime: undefined, limit: 50 });
    expect(calls[0]!.url).toBe("https://api.bybit.com/v5/account/transaction-log?accountType=UNIFIED&limit=50");
  });

  test("testnet routes to the testnet host", async () => {
    const calls = mockFetch({ retCode: 0, retMsg: "OK", result: { list: [] } });
    const client = new BybitRestClient({ key: "k", secret: "s", testnet: true });
    await client.getWalletBalance({ accountType: "SPOT" });
    expect(calls[0]!.url.startsWith("https://api-testnet.bybit.com/")).toBe(true);
  });

  test("maps a gateway HTTP 401 to an auth retCode (so it surfaces as auth_failed)", async () => {
    mockFetch({}, false, 401);
    const client = new BybitRestClient({ key: "bad", secret: "bad" });
    const r = await client.getWalletBalance({ accountType: "UNIFIED" });
    expect(r.retCode).toBe(10003);
  });

  test("throws on a 5xx transport failure", async () => {
    mockFetch({}, false, 503);
    const client = new BybitRestClient({ key: "k", secret: "s" });
    await expect(client.getWalletBalance({ accountType: "UNIFIED" })).rejects.toThrow(/Bybit HTTP 503/);
  });
});

describe("BybitConnector end-to-end parse via mocked fetch", () => {
  test("fetchHoldings parses wallet-balance JSON into Holdings and skips zero balances", async () => {
    mockFetch({
      retCode: 0,
      retMsg: "OK",
      result: {
        list: [
          {
            accountType: "UNIFIED",
            coin: [
              { coin: "BTC", walletBalance: "0.5", usdValue: "30000", equity: "0.5" },
              { coin: "ZERO", walletBalance: "0", usdValue: "0" },
            ],
          },
        ],
      },
    });
    const c = new BybitConnector();
    const ctx = {
      account: { id: "bybit:UNIFIED", connectorId: "bybit", label: "Bybit", createdAt: 0, metadata: {} },
      credentials: { apiKey: "k", apiSecret: "s", accountType: "UNIFIED" },
    } as unknown as Parameters<BybitConnector["fetchHoldings"]>[0];

    const res = await c.fetchHoldings(ctx);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.length).toBe(1);
      expect(res.value[0]!.symbol).toBe("BTC");
      expect(res.value[0]!.quantity).toBe(0.5);
      expect(res.value[0]!.value).toBe(30000);
      expect(res.value[0]!.currentPrice).toBe(60000);
    }
  });

  test("fetchHoldings maps a non-zero retCode to an error", async () => {
    mockFetch({ retCode: 10003, retMsg: "API key is invalid", result: { list: [] } });
    const c = new BybitConnector();
    const ctx = {
      account: { id: "bybit:UNIFIED", connectorId: "bybit", label: "Bybit", createdAt: 0, metadata: {} },
      credentials: { apiKey: "bad", apiSecret: "bad", accountType: "UNIFIED" },
    } as unknown as Parameters<BybitConnector["fetchHoldings"]>[0];

    const res = await c.fetchHoldings(ctx);
    expect(res.ok).toBe(false);
  });

  // REGRESSION: an expired key (33004) failed every accountType with auth_failed,
  // but the connector wrapped it as upstream_error — which the orchestrator
  // treats as transient and papers over with cached data. It must stay auth_failed.
  test("expired key on every accountType surfaces as auth_failed, not upstream_error", async () => {
    mockFetch({ retCode: 33004, retMsg: "Your api key has expired.", result: { list: [] } });
    const c = new BybitConnector();
    const ctx = {
      account: { id: "bybit:UNIFIED", connectorId: "bybit", label: "Bybit", createdAt: 0, metadata: {} },
      credentials: { apiKey: "k", apiSecret: "s", accountType: "UNIFIED", accountTypes: ["FUND"] },
    } as unknown as Parameters<BybitConnector["fetchHoldings"]>[0];

    const holdings = await c.fetchHoldings(ctx);
    expect(holdings.ok).toBe(false);
    if (!holdings.ok) {
      expect(holdings.error.kind).toBe("auth_failed");
      expect(holdings.error.message).toContain("UNIFIED");
      expect(holdings.error.message).toContain("FUND");
    }

    const txs = await c.fetchTransactions(ctx);
    expect(txs.ok).toBe(false);
    if (!txs.ok) expect(txs.error.kind).toBe("auth_failed");
  });

  test("mixed per-accountType failures stay upstream_error", async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      const body =
        n === 1
          ? { retCode: 33004, retMsg: "Your api key has expired.", result: { list: [] } }
          : { retCode: 10016, retMsg: "server error", result: { list: [] } };
      return { ok: true, status: 200, statusText: "OK", json: async () => body } as unknown as Response;
    }) as unknown as typeof fetch;
    const c = new BybitConnector();
    const ctx = {
      account: { id: "bybit:UNIFIED", connectorId: "bybit", label: "Bybit", createdAt: 0, metadata: {} },
      credentials: { apiKey: "k", apiSecret: "s", accountType: "UNIFIED", accountTypes: ["FUND"] },
    } as unknown as Parameters<BybitConnector["fetchHoldings"]>[0];

    const res = await c.fetchHoldings(ctx);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("upstream_error");
  });
});

// ── FUND wallet + Unified Trading Account behaviour ──────────────────────────
// On a UTA, wallet-balance rejects everything but UNIFIED (retCode 10001), so
// FUND balances were invisible and CONTRACT/SPOT produced noise warnings.

type Route = (url: string) => { status?: number; body: unknown };

function routeFetch(route: Route): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    urls.push(u);
    const { status = 200, body } = route(u);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "ERR",
      json: async () => body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return urls;
}

const UTA_ONLY = { retCode: 10001, retMsg: "accountType only support UNIFIED.", result: {} };
const UNIFIED_OK = {
  retCode: 0,
  retMsg: "OK",
  result: { list: [{ accountType: "UNIFIED", coin: [{ coin: "ETH", walletBalance: "1", usdValue: "2500" }] }] },
};
const FUND_OK = {
  retCode: 0,
  retMsg: "OK",
  result: {
    accountType: "FUND",
    balance: [
      { coin: "BTC", walletBalance: "0.5", transferBalance: "0.5" },
      { coin: "USDT", walletBalance: "100", transferBalance: "100" },
      { coin: "ZERO", walletBalance: "0" },
    ],
  },
};
const TICKERS_OK = {
  retCode: 0,
  retMsg: "OK",
  result: { category: "spot", list: [{ symbol: "BTCUSDT", lastPrice: "80000" }, { symbol: "ETHBTC", lastPrice: "0.03" }] },
};

function utaCtx(): Parameters<BybitConnector["fetchHoldings"]>[0] {
  return {
    account: { id: "bybit:UNIFIED", connectorId: "bybit", label: "Bybit", createdAt: 0, metadata: {} },
    credentials: { apiKey: "k", apiSecret: "s", accountType: "UNIFIED", accountTypes: ["CONTRACT", "SPOT", "FUND"] },
  } as unknown as Parameters<BybitConnector["fetchHoldings"]>[0];
}

describe("BybitConnector on a Unified Trading Account", () => {
  test("FUND comes from query-account-coins-balance, priced via spot tickers; CONTRACT/SPOT skipped silently", async () => {
    const urls = routeFetch((u) => {
      if (u.includes("/v5/asset/transfer/query-account-coins-balance")) return { body: FUND_OK };
      if (u.includes("/v5/market/tickers")) return { body: TICKERS_OK };
      if (u.includes("accountType=UNIFIED")) return { body: UNIFIED_OK };
      return { body: UTA_ONLY }; // CONTRACT / SPOT via wallet-balance
    });

    const res = await new BybitConnector().fetchHoldings(utaCtx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // FUND never goes through wallet-balance.
    expect(urls.some((u) => u.includes("wallet-balance") && u.includes("accountType=FUND"))).toBe(false);

    const bySym = Object.fromEntries(res.value.map((h) => [`${h.metadata?.accountType}:${h.symbol}`, h]));
    expect(bySym["UNIFIED:ETH"]!.value).toBe(2500);
    expect(bySym["FUND:BTC"]!.quantity).toBe(0.5);
    expect(bySym["FUND:BTC"]!.currentPrice).toBe(80000);
    expect(bySym["FUND:BTC"]!.value).toBe(40000);
    expect(bySym["FUND:USDT"]!.value).toBe(100);
    expect(bySym["FUND:ZERO"]).toBeUndefined();

    // No UTA noise: nothing stashed as a per-type warning.
    expect(res.value.every((h) => h.metadata?.__chainWarnings === undefined)).toBe(true);
  });

  test("ticker failure still returns FUND quantities, without value, plus a warning", async () => {
    routeFetch((u) => {
      if (u.includes("/v5/asset/transfer/query-account-coins-balance")) return { body: FUND_OK };
      if (u.includes("/v5/market/tickers")) return { status: 503, body: {} };
      if (u.includes("accountType=UNIFIED")) return { body: UNIFIED_OK };
      return { body: UTA_ONLY };
    });

    const res = await new BybitConnector().fetchHoldings(utaCtx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const btc = res.value.find((h) => h.symbol === "BTC" && h.metadata?.accountType === "FUND")!;
    expect(btc.quantity).toBe(0.5);
    expect(btc.value).toBeUndefined();
    const usdt = res.value.find((h) => h.symbol === "USDT" && h.metadata?.accountType === "FUND")!;
    expect(usdt.value).toBe(100); // USDT is pegged at $1 without a ticker
    const warnings = res.value.flatMap((h) => (h.metadata?.__chainWarnings as string[] | undefined) ?? []);
    expect(warnings.some((w) => w.includes("FUND: price lookup failed"))).toBe(true);
  });

  test("FUND permission error surfaces as a warning while UNIFIED data still returns", async () => {
    routeFetch((u) => {
      if (u.includes("/v5/asset/transfer/query-account-coins-balance")) {
        return { body: { retCode: 10005, retMsg: "Permission denied", result: {} } };
      }
      if (u.includes("accountType=UNIFIED")) return { body: UNIFIED_OK };
      return { body: UTA_ONLY };
    });

    const res = await new BybitConnector().fetchHoldings(utaCtx());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((h) => h.symbol)).toEqual(["ETH"]);
    const warnings = res.value.flatMap((h) => (h.metadata?.__chainWarnings as string[] | undefined) ?? []);
    expect(warnings).toEqual([expect.stringContaining("FUND (auth_failed)")]);
  });

  test("CONTRACT's 10001 is NOT skipped when UNIFIED isn't being queried", async () => {
    routeFetch(() => ({ body: UTA_ONLY }));
    const ctx = {
      account: { id: "bybit:CONTRACT", connectorId: "bybit", label: "Bybit", createdAt: 0, metadata: {} },
      credentials: { apiKey: "k", apiSecret: "s", accountType: "CONTRACT" },
    } as unknown as Parameters<BybitConnector["fetchHoldings"]>[0];
    const res = await new BybitConnector().fetchHoldings(ctx);
    expect(res.ok).toBe(false);
  });

  test("validateCredentials with FUND as primary type uses the asset endpoint", async () => {
    const urls = routeFetch(() => ({ body: FUND_OK }));
    const res = await new BybitConnector().validateCredentials({
      apiKey: "k",
      apiSecret: "s",
      accountType: "FUND",
    });
    expect(res.ok).toBe(true);
    expect(urls[0]).toContain("/v5/asset/transfer/query-account-coins-balance");
  });
});
