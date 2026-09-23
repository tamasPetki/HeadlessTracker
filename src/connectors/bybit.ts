// Bybit V5 connector — first end-to-end vertical (Day 1).
// Implements src/connectors/types.ts:Connector. Uses a tiny in-house signed-fetch
// client (./bybit-rest.ts) instead of the `bybit-api` SDK: we only need two
// read-only GET endpoints, and the SDK pulled its whole webpack build toolchain
// (via optionalDependencies) into every install. Zero added dependencies now.
//
// Account model: Bybit users typically have a single UNIFIED trading account
// (post-2023 migration), but classic users may still have SPOT + DERIVATIVES + FUNDING
// as separate sub-accounts. We model each as its own Account row with accountType
// in the credentials. Default setup probes UNIFIED first, falls back to SPOT.
//
// V5 docs: https://bybit-exchange.github.io/docs/v5/intro

import { BybitRestClient } from "./bybit-rest.ts";

import type { Connector, ConnectorContext, ConnectorCredentials } from "./types.ts";
import type { ConnectorErrorKind, Holding, Result, Transaction } from "../types.ts";
import { err, ok } from "../types.ts";

export type BybitAccountType = "UNIFIED" | "CONTRACT" | "SPOT" | "FUND";

const VALID_ACCOUNT_TYPES: ReadonlyArray<BybitAccountType> = ["UNIFIED", "CONTRACT", "SPOT", "FUND"];

interface BybitCreds extends ConnectorCredentials {
  apiKey: string;
  apiSecret: string;
  // Legacy single-type field. New code should populate accountTypes[]; we keep
  // accountType for back-compat with v0.7.x vaults. Used as the primary
  // identifier when deriving account IDs (`bybit:UNIFIED`, etc.).
  accountType: BybitAccountType;
  // v0.13.2+: additional account types this credential should fan out across
  // in fetchHoldings / fetchTransactions. A Bybit API key always covers all
  // account types the user has enabled — this just tells us WHICH ones to
  // query. If absent, we query only `accountType`. Common pattern: tracking
  // UNIFIED + FUND together so funding-wallet balances aren't invisible.
  accountTypes?: BybitAccountType[];
  // testnet=true uses api-testnet.bybit.com, useful for setup validation.
  testnet?: boolean;
}

function isBybitCreds(c: ConnectorCredentials): c is BybitCreds {
  if (typeof c.apiKey !== "string" || typeof c.apiSecret !== "string") return false;
  if (typeof c.accountType !== "string" || !VALID_ACCOUNT_TYPES.includes(c.accountType as BybitAccountType)) {
    return false;
  }
  if (c.accountTypes !== undefined) {
    if (!Array.isArray(c.accountTypes)) return false;
    if (c.accountTypes.length === 0) return false;
    for (const t of c.accountTypes) {
      if (typeof t !== "string" || !VALID_ACCOUNT_TYPES.includes(t as BybitAccountType)) return false;
    }
  }
  return true;
}

// Resolve the set of account types this credential should fan out across.
// Always includes the primary `accountType`; merges in any additional ones
// the user opted into via `accountTypes[]`. Deduped, primary-first ordering.
function getAccountTypes(creds: BybitCreds): BybitAccountType[] {
  const out: BybitAccountType[] = [creds.accountType];
  if (creds.accountTypes) {
    for (const t of creds.accountTypes) {
      if (!out.includes(t)) out.push(t);
    }
  }
  return out;
}

function clientFor(creds: BybitCreds): BybitRestClient {
  return new BybitRestClient({
    key: creds.apiKey,
    secret: creds.apiSecret,
    testnet: creds.testnet ?? false,
  });
}

// When every accountType failed the SAME way (e.g. an expired key fails UNIFIED
// and FUND alike with auth_failed), report that kind rather than a generic
// upstream_error. The orchestrator treats upstream_error as transient (it may
// serve a recent cached snapshot), so mislabelling a dead key as upstream_error
// would hide it. Mixed failures stay upstream_error.
function combinedErrorKind(kinds: ConnectorErrorKind[]): ConnectorErrorKind {
  return kinds.length > 0 && kinds.every((k) => k === kinds[0]) ? kinds[0]! : "upstream_error";
}

// On a Unified Trading Account, wallet-balance only accepts UNIFIED; CONTRACT
// and SPOT balances live inside UNIFIED already. Bybit answers those types with
// retCode 10001 "accountType only support UNIFIED" — not a failure worth
// surfacing when UNIFIED itself is being queried.
function isUtaOnlyUnifiedError(retCode: number, retMsg: string): boolean {
  return retCode === 10001 && /only support UNIFIED/i.test(retMsg);
}

// Bybit V5 returns retCode 0 on success, non-zero on logical errors.
// Map common retCodes to our ConnectorError kinds. Unknown codes → upstream_error.
// Exported for unit-testability — the SDK call path is hard to mock cleanly.
export function mapBybitError(retCode: number, retMsg: string): { kind: Parameters<typeof err>[0]; message: string } {
  // 10003: api key invalid, 10004: bad sign, 10005: permission denied
  if ([10003, 10004, 10005, 33004, 110001].includes(retCode)) {
    return { kind: "auth_failed", message: `Bybit auth failed (${retCode}): ${retMsg}` };
  }
  // 10006: too many visits / rate limit
  if (retCode === 10006 || retCode === 10018) {
    return { kind: "rate_limited", message: `Bybit rate limit hit: ${retMsg}` };
  }
  // 10016: server error / 10002: time mismatch (often network/server issue)
  if (retCode === 10016 || retCode === 10002) {
    return { kind: "upstream_error", message: `Bybit upstream error (${retCode}): ${retMsg}` };
  }
  return { kind: "upstream_error", message: `Bybit error (${retCode}): ${retMsg}` };
}

export class BybitConnector implements Connector {
  readonly id = "bybit" as const;
  readonly displayName = "Bybit (V5)";
  readonly defaultCacheTtlSec = 120;

  async validateCredentials(
    creds: ConnectorCredentials,
    signal?: AbortSignal
  ): Promise<Result<void>> {
    if (!isBybitCreds(creds)) {
      return err(
        "schema_mismatch",
        "Bybit credentials must include { apiKey, apiSecret, accountType: 'UNIFIED'|'CONTRACT'|'SPOT'|'FUND' }"
      );
    }
    const client = clientFor(creds);
    try {
      const resp =
        creds.accountType === "FUND"
          ? await client.getAccountCoinsBalance({ accountType: "FUND" }, signal)
          : await client.getWalletBalance({ accountType: creds.accountType }, signal);
      if (signal?.aborted) return err("network_timeout", "Aborted by caller");
      if (resp.retCode !== 0) {
        const { kind, message } = mapBybitError(resp.retCode, resp.retMsg);
        return err(kind, message);
      }
      return ok(undefined);
    } catch (e) {
      return err("network_error", `Bybit reachability check failed: ${(e as Error).message}`, { cause: e });
    }
  }

  async fetchHoldings(ctx: ConnectorContext): Promise<Result<Holding[]>> {
    if (!isBybitCreds(ctx.credentials)) {
      return err("schema_mismatch", "Bybit credentials malformed");
    }
    const creds = ctx.credentials;
    const client = clientFor(creds);
    const types = getAccountTypes(creds);
    const now = Date.now();
    const holdings: Holding[] = [];
    const errors: string[] = [];
    const errorKinds: ConnectorErrorKind[] = [];

    // Fan out per accountType. A single API key covers all enabled types,
    // but Bybit's getWalletBalance requires a separate call per type. Run in
    // parallel — Bybit V5's per-key rate limit (10 req/sec for /v5/account/*)
    // easily handles 4 simultaneous calls.
    // FUND is not served by wallet-balance on UTA accounts — it has its own
    // endpoint (and no usdValue). Start it alongside the wallet-balance calls.
    const fundPromise = types.includes("FUND") ? this.fetchFundHoldings(client, ctx, now) : null;
    const walletTypes = types.filter((t) => t !== "FUND");

    const perType = await Promise.all(
      walletTypes.map(async (accountType) => {
        try {
          const resp = await client.getWalletBalance({ accountType }, ctx.signal);
          return { accountType, resp, err: null as Error | null };
        } catch (e) {
          return { accountType, resp: null, err: e as Error };
        }
      })
    );
    if (ctx.signal?.aborted) return err("network_timeout", "Aborted by caller");

    for (const { accountType, resp, err: thrown } of perType) {
      if (thrown) {
        errors.push(`${accountType}: ${thrown.message}`);
        errorKinds.push("network_error");
        continue;
      }
      if (!resp || resp.retCode !== 0) {
        if (
          resp &&
          accountType !== "UNIFIED" &&
          walletTypes.includes("UNIFIED") &&
          isUtaOnlyUnifiedError(resp.retCode, resp.retMsg)
        ) {
          continue; // UTA: this type's balance is already inside UNIFIED
        }
        const { kind, message } = mapBybitError(resp?.retCode ?? -1, resp?.retMsg ?? "no response");
        // Per-type permission errors are common when the API key only has
        // certain account types enabled (e.g. read-only on UNIFIED but not
        // FUND). Tag with the type so the user can see which one needs perms.
        errors.push(`${accountType} (${kind}): ${message}`);
        errorKinds.push(kind);
        continue;
      }
      for (const account of resp.result?.list ?? []) {
        for (const coin of account.coin ?? []) {
          const qty = parseFloat(coin.walletBalance ?? "0");
          if (qty === 0) continue;
          const usdValue = parseFloat(coin.usdValue ?? "0");
          const currentPrice = qty > 0 ? usdValue / qty : undefined;
          holdings.push({
            accountId: ctx.account.id,
            symbol: coin.coin,
            assetClass: "crypto",
            quantity: qty,
            currentPrice,
            value: usdValue,
            valueCurrency: "USD",
            metadata: {
              accountType: account.accountType,
              equity: coin.equity,
              unrealisedPnl: coin.unrealisedPnl,
              cumRealisedPnl: coin.cumRealisedPnl,
            },
            fetchedAt: now,
          });
        }
      }
    }

    if (fundPromise) {
      const fund = await fundPromise;
      if (fund.ok) {
        holdings.push(...fund.value.holdings);
        errors.push(...fund.value.warnings);
      } else {
        errors.push(`FUND (${fund.error.kind}): ${fund.error.message}`);
        errorKinds.push(fund.error.kind);
      }
    }

    // Partial-success policy mirrors MetaMask: hard error only when EVERY
    // accountType failed. Otherwise return what we got and surface the
    // per-type errors via metadata on the first holding.
    if (holdings.length === 0 && errors.length > 0) {
      return err(combinedErrorKind(errorKinds), `All Bybit account types failed: ${errors.join("; ")}`);
    }
    if (errors.length > 0 && holdings.length > 0) {
      const first = holdings[0]!;
      first.metadata = { ...(first.metadata ?? {}), __chainWarnings: errors };
    }

    return ok(holdings);
  }

  // FUND wallet via /v5/asset/transfer/query-account-coins-balance. The endpoint
  // returns quantities only, so each coin is priced from Bybit's public spot
  // tickers (COINUSDT, USDT = $1). Pricing is best-effort: if the ticker call
  // fails, quantities are still returned (value undefined) plus a warning.
  private async fetchFundHoldings(
    client: BybitRestClient,
    ctx: ConnectorContext,
    now: number
  ): Promise<Result<{ holdings: Holding[]; warnings: string[] }>> {
    let resp;
    try {
      resp = await client.getAccountCoinsBalance({ accountType: "FUND" }, ctx.signal);
    } catch (e) {
      return err("network_error", (e as Error).message, { cause: e });
    }
    if (resp.retCode !== 0) {
      const { kind, message } = mapBybitError(resp.retCode, resp.retMsg);
      return err(kind, message);
    }

    const coins = (resp.result?.balance ?? [])
      .map((b) => ({ coin: b.coin, qty: parseFloat(b.walletBalance ?? "0"), transferBalance: b.transferBalance }))
      .filter((c) => c.qty > 0);
    if (coins.length === 0) return ok({ holdings: [], warnings: [] });

    const warnings: string[] = [];
    const prices = new Map<string, number>([["USDT", 1]]);
    try {
      const tickers = await client.getSpotTickers(ctx.signal);
      for (const t of tickers.result?.list ?? []) {
        if (!t.symbol.endsWith("USDT")) continue;
        const px = parseFloat(t.lastPrice ?? "");
        if (Number.isFinite(px) && px > 0) prices.set(t.symbol.slice(0, -4), px);
      }
    } catch (e) {
      warnings.push(`FUND: price lookup failed (${(e as Error).message}); balances shown without USD value`);
    }

    const holdings: Holding[] = coins.map(({ coin, qty, transferBalance }) => {
      const px = prices.get(coin);
      return {
        accountId: ctx.account.id,
        symbol: coin,
        assetClass: "crypto",
        quantity: qty,
        currentPrice: px,
        value: px !== undefined ? qty * px : undefined,
        valueCurrency: "USD",
        metadata: { accountType: "FUND", transferBalance },
        fetchedAt: now,
      };
    });
    return ok({ holdings, warnings });
  }

  async fetchTransactions(
    ctx: ConnectorContext,
    since?: number
  ): Promise<Result<Transaction[]>> {
    if (!isBybitCreds(ctx.credentials)) {
      return err("schema_mismatch", "Bybit credentials malformed");
    }
    const creds = ctx.credentials;
    const client = clientFor(creds);
    const types = getAccountTypes(creds);
    const txs: Transaction[] = [];
    const errors: string[] = [];
    const errorKinds: ConnectorErrorKind[] = [];

    // V5 transaction-log: /v5/account/transaction-log — returns trades,
    // settlements, transfers, fees in one stream. Note: FUND wallet
    // transactions are NOT exposed via this endpoint (Bybit limits it to
    // UNIFIED + CONTRACT). For FUND we'd need /v5/asset/transfer-record
    // which we'll wire up later if needed; for now FUND silent-skips here
    // so PnL-from-history stays accurate for trading types only.
    const txTypes = types.filter((t) => t === "UNIFIED" || t === "CONTRACT");

    const perType = await Promise.all(
      txTypes.map(async (accountType) => {
        try {
          const resp = await client.getTransactionLog(
            {
              accountType,
              startTime: since,
              limit: 50,
            },
            ctx.signal
          );
          return { accountType, resp, err: null as Error | null };
        } catch (e) {
          return { accountType, resp: null, err: e as Error };
        }
      })
    );
    if (ctx.signal?.aborted) return err("network_timeout", "Aborted by caller");

    for (const { accountType, resp, err: thrown } of perType) {
      if (thrown) {
        errors.push(`${accountType}: ${thrown.message}`);
        errorKinds.push("network_error");
        continue;
      }
      if (!resp || resp.retCode !== 0) {
        const { kind, message } = mapBybitError(resp?.retCode ?? -1, resp?.retMsg ?? "no response");
        errors.push(`${accountType} (${kind}): ${message}`);
        errorKinds.push(kind);
        continue;
      }
      for (const item of resp.result?.list ?? []) {
        const mapped: Transaction["type"] =
          item.type === "TRADE" ? "trade" :
          item.type === "TRANSFER_IN" ? "deposit" :
          item.type === "TRANSFER_OUT" ? "withdraw" :
          item.type === "INTEREST" ? "interest" :
          item.type === "AIRDROP" ? "reward" :
          item.type === "FEE_REFUND" ? "fee" :
          "trade";

        txs.push({
          accountId: ctx.account.id,
          txId: `${accountType}:${item.transactionTime}:${item.tradeId ?? item.symbol ?? "unknown"}`,
          type: mapped,
          symbol: item.symbol,
          quantity: item.qty ? parseFloat(item.qty) : undefined,
          price: item.tradePrice ? parseFloat(item.tradePrice) : undefined,
          fee: item.fee ? parseFloat(item.fee) : undefined,
          feeCurrency: item.currency,
          valueCurrency: item.currency ?? "USD",
          timestamp: parseInt(item.transactionTime, 10),
          metadata: {
            type: item.type,
            sourceAccountType: accountType,
            cashFlow: item.cashFlow,
            change: item.change,
            funding: item.funding,
          },
        });
      }
    }

    if (txs.length === 0 && errors.length > 0) {
      return err(combinedErrorKind(errorKinds), `All Bybit account types failed: ${errors.join("; ")}`);
    }
    return ok(txs);
  }
}
