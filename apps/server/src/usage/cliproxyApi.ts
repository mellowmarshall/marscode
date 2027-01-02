import {
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";
import type { UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import {
  AuthFile,
  CODEX_HUB,
  CREDIT_URL,
  creditRedeemRequestId,
  decodeConsumeResponse,
  HUB_PROVIDERS,
  listedIdentity,
  type HubCall,
  type HubProvider,
} from "./cliproxyProviders.ts";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = transportErrorCode(error);
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const toSourceError = (error: unknown) =>
  isUsageLimitSourceError(error)
    ? error
    : new UsageLimitSourceError({ detail: describeManagementFailure(error) });

// Both APIs take the same requests and give the same answers.
const V0_ROUTES = {
  accounts: "v0/management/auth-files",
  accountModels: "v0/management/auth-files/models",
  apiCall: "v0/management/api-call",
  clearCooldown: "v0/management/reset-quota",
};
const V8_ROUTES: typeof V0_ROUTES = {
  accounts: "v8/management/credentials",
  accountModels: "v8/management/credentials/models",
  apiCall: "v8/management/requests/api-call",
  clearCooldown: "v8/management/routing/cooldown/reset",
};
/** A hub with the API its account list answered on, which the rest of the operation keeps. */
type ConnectedHub = CliproxyHub & { readonly routes: typeof V0_ROUTES };

const isMissingRoute = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  error.reason.response.status === 404;

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  const send = Effect.fnUntraced(function* (hub: CliproxyHub, path: string, body?: unknown) {
    const url = yield* Effect.try({
      try: () => {
        const base = new URL(hub.url);
        // Users often paste the hub's web panel URL, which ends in management.html.
        base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
        return new URL(path, base).toString();
      },
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });
    const request = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    return yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("15 seconds"),
      );
  });

  const management = Effect.fn("CliproxyApi.management")(function* (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
  ) {
    return yield* send(hub, path, body).pipe(Effect.mapError(toSourceError));
  });

  // v0 goes first: CLIProxyAPI 8.2.0+ answers its retired v0 routes with 404, while gateways that
  // copy only the v0 API refuse v8 in many ways (Magpie's read-only keys get 403).
  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const list = (routes: typeof V0_ROUTES) =>
      send(hub, routes.accounts).pipe(Effect.map((response) => ({ routes, response })));
    const { routes, response } = yield* list(V0_ROUTES).pipe(
      Effect.catchIf(isMissingRoute, () => list(V8_ROUTES)),
      Effect.mapError(toSourceError),
    );
    const connected: ConnectedHub = { ...hub, routes };
    return { hub: connected, files: (yield* decodeAuthFiles(response)).files };
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: ConnectedHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `${hub.routes.accountModels}?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: ConnectedHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    rateLimitDetail: string,
    data?: unknown,
  ) {
    const raw = yield* management(hub, hub.routes.apiCall, {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new UsageLimitSourceError({
        detail:
          response.status_code === 429
            ? rateLimitDetail
            : `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: ConnectedHub,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const call: HubCall = (url, data) =>
      apiCall(
        hub,
        account,
        provider.header(account),
        url,
        "The provider is rate-limiting usage checks for this account. T3 Code retries on the next refresh.",
        data,
      );
    const reading = yield* provider.read({ account, call, checkedAt }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    return { id: account.id, driver: provider.driver, ...reading };
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    config: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const { hub, files: accounts } = yield* authFiles(config).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    const readable = accounts.flatMap((account) => {
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider && !account.disabled ? [{ account, provider }] : [];
    });
    const unreadProviders = [
      ...new Set(
        accounts.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const [readings, models] = yield* Effect.all(
      [
        Effect.forEach(readable, ({ account, provider }) => readAccount(hub, account, provider), {
          concurrency: 16,
        }),
        Effect.forEach(
          readable,
          ({ account }) =>
            routedModels(hub, account).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.orElseSucceed(() => Option.none()),
            ),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: 2 },
    );
    return {
      accounts: readings.map((reading, index) => {
        const listed = models[index];
        return listed && Option.isSome(listed) ? { ...reading, models: listed.value } : reading;
      }),
      unreadProviders,
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    config: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const { hub, files } = yield* authFiles(config);
      const account = files.find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        "The provider is rate-limiting reset-credit redemptions for this account. Try again later.",
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      const cleared = yield* management(hub, hub.routes.clearCooldown, {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  return { readAccounts, consume };
});
