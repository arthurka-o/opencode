export * as UsageLimits from "./usage-limits.js"

import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { UsageLimits } from "@opencode/schema/usage-limits"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Context, Duration, Effect, Layer, Result, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { ConsoleAccess } from "./console-access.js"
import { Flag } from "./flag.js"
import { Credential } from "./credential.js"
import { Integration } from "./integration.js"

export const Info = UsageLimits.Info
export type Info = UsageLimits.Info

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("UsageLimits.UnavailableError", {
  message: Schema.String,
}) {}

export interface Interface {
  /** Usage reported by the location's connected subscription providers. */
  readonly get: () => Effect.Effect<Info | undefined, UnavailableError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/UsageLimits") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const http = yield* HttpClient.HttpClient
    const flags = yield* Flag.Service
    const credentials = yield* Credential.Service

    const get = Effect.fn("UsageLimits.get")(function* () {
      const [workspace, subscription, plan] = yield* Effect.all(
        [
          readSource(readConsole(integrations, http)),
          readSource(
            flags
              .enabled("openai_usage")
              .pipe(
                Effect.flatMap((enabled) =>
                  enabled ? readOpenAI(integrations, credentials, http) : Effect.succeed(undefined),
                ),
              ),
          ),
          flags
            .enabled("minimax_usage")
            .pipe(
              Effect.flatMap((enabled) => (enabled ? readMiniMax(integrations, http) : Effect.succeed(undefined))),
            ),
        ],
        { concurrency: 3 },
      )
      const console = Result.isSuccess(workspace) ? workspace.success : undefined
      const openai = Result.isSuccess(subscription) ? subscription.success : undefined
      const allowances = [...(console?.allowances ?? []), ...(openai ? [openai] : []), ...(plan?.allowances ?? [])]
      const failed = [
        ...(Result.isFailure(workspace) ? [{ providerID: Provider.ID.opencode, error: workspace.failure }] : []),
        ...(Result.isFailure(subscription) ? [{ providerID: Provider.ID.openai, error: subscription.failure }] : []),
        ...(plan?.failed ?? []),
      ]
      if (!console && allowances.length === 0) {
        if (failed.length > 0) return yield* failed[0].error
        return undefined
      }
      return {
        ...(console ? { workspace: console.workspace } : {}),
        ...(failed.length > 0 ? { unavailable: failed.map((entry) => entry.providerID) } : {}),
        allowances,
        budgets: console?.budgets ?? [],
      }
    })

    return Service.of({ get })
  }),
)

function readSource<A>(read: Effect.Effect<A, UnavailableError>) {
  return read.pipe(
    Effect.timeoutOrElse({
      // Return partial results before the dialog's 15-second load deadline.
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(new UnavailableError({ message: "Provider usage limits timed out" })),
    }),
    Effect.result,
  )
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, Credential.node, Flag.node, httpClient],
})

// One budget as `GET /api/policies/current-budgets` describes it.
const ConsoleBudget = Schema.Struct({
  ruleID: Schema.String,
  limitDollars: Schema.Finite,
  spentDollars: Schema.Finite,
  scope: UsageLimits.Budget.fields.scope,
  per: UsageLimits.Budget.fields.per,
  coverage: UsageLimits.Budget.fields.coverage,
  models: Schema.Array(
    Schema.Struct({
      providerID: Schema.String,
      modelID: Schema.String,
      name: Schema.String,
      spentDollars: Schema.optional(Schema.Finite),
    }),
  ),
  vendors: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  inputPriceAtLeast: Schema.optional(Schema.Finite),
  picked: Schema.Boolean,
  shared: Schema.Boolean,
  resetsAt: Schema.DateFromString,
})

const GoMeter = Schema.Struct({
  status: Schema.Literals(["ok", "rate-limited"]),
  percent: UsageLimits.Window.fields.percent,
  resetsAt: Schema.DateFromString,
})
const GoUsage = Schema.Struct({ usage: Schema.Struct({ rolling: GoMeter, weekly: GoMeter, monthly: GoMeter }) })
const OpenAIWindow = Schema.Struct({
  used_percent: UsageLimits.Window.fields.percent,
  limit_window_seconds: Schema.Finite,
  reset_at: Schema.Finite,
})
const OpenAIRateLimit = Schema.Struct({
  primary_window: Schema.optional(Schema.NullOr(OpenAIWindow)),
  secondary_window: Schema.optional(Schema.NullOr(OpenAIWindow)),
})
const OpenAIAdditionalRateLimit = Schema.Struct({
  limit_name: Schema.String,
  rate_limit: Schema.optional(Schema.NullOr(OpenAIRateLimit)),
})
const OpenAIUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.NullOr(Schema.String)),
  rate_limit: Schema.optional(Schema.NullOr(OpenAIRateLimit)),
  additional_rate_limits: Schema.optional(Schema.NullOr(Schema.Array(OpenAIAdditionalRateLimit))),
  code_review_rate_limit: Schema.optional(Schema.NullOr(OpenAIRateLimit)),
})

function readConsole(integrations: Integration.Interface, http: HttpClient.HttpClient) {
  return Effect.gen(function* () {
    const connection = yield* integrations.connection.active(Integration.ID.make("opencode"))
    if (!connection) return undefined
    const credential = yield* integrations.connection
      .resolve(connection)
      .pipe(Effect.mapError((error) => new UnavailableError({ message: error.message })))
    if (!credential || credential.type === "external") return undefined
    const workspaceID = credential.metadata?.orgID
    if (typeof workspaceID !== "string") return undefined
    const server = ConsoleAccess.server(credential)
    const [budgets, go] = yield* Effect.all(
      [readBudgets(http, server, credential), readGo(http, server, credential, workspaceID)],
      { concurrency: 2 },
    )
    return {
      workspace: {
        id: workspaceID,
        ...(typeof credential.metadata?.orgName === "string" ? { name: credential.metadata.orgName } : {}),
        usageURL: `${server}/${workspaceID}/activity/overview`,
      },
      allowances: go ? [go] : [],
      budgets,
    }
  })
}

function readOpenAI(
  integrations: Integration.Interface,
  credentials: Credential.Interface,
  http: HttpClient.HttpClient,
) {
  return Effect.gen(function* () {
    const connection = yield* integrations.connection.active(Integration.ID.make("openai"))
    if (connection?.type !== "credential" || connection.method !== "oauth") return undefined
    const stored = (yield* credentials.get(connection.id))?.value
    if (stored?.type !== "oauth") return undefined
    // Token-sharing grants target api.openai.com/v1, not the Codex backend.
    if (
      stored.methodID === "chatgpt-token-sharing" ||
      (stored.methodID === "chatgpt-browser" && typeof stored.metadata?.clientID === "string")
    )
      return {
        providerID: Provider.ID.openai,
        name: "ChatGPT",
        usageURL: "https://chatgpt.com/settings/usage",
        windows: [],
      }
    if (stored.methodID !== "chatgpt-browser" && stored.methodID !== "chatgpt-headless") return undefined
    const credential = yield* integrations.connection
      .resolve(connection)
      .pipe(Effect.mapError((error) => new UnavailableError({ message: error.message })))
    if (credential?.type !== "oauth" || credential.methodID !== stored.methodID) return undefined
    const usage = yield* readOpenAIUsage(http, credential)
    const windows = [
      ...(usage.rate_limit ? rateLimitWindows("codex", usage.rate_limit) : []),
      ...(usage.code_review_rate_limit
        ? rateLimitWindows("code-review", usage.code_review_rate_limit, "Code review")
        : []),
      ...(usage.additional_rate_limits ?? []).flatMap((limit) =>
        limit.rate_limit ? rateLimitWindows(`additional:${limit.limit_name}`, limit.rate_limit, limit.limit_name) : [],
      ),
    ]
    if (windows.length === 0) return undefined
    return {
      providerID: Provider.ID.openai,
      name: "OpenAI",
      ...(usage.plan_type ? { plan: usage.plan_type } : {}),
      windows,
    }
  })
}

function readOpenAIUsage(http: HttpClient.HttpClient, credential: Credential.OAuth) {
  return HttpClient.withScope(http)
    .execute(
      HttpClientRequest.get("https://chatgpt.com/backend-api/wham/usage").pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(credential.access),
        HttpClientRequest.setHeaders(
          typeof credential.metadata?.accountID === "string"
            ? { "ChatGPT-Account-Id": credential.metadata.accountID }
            : {},
        ),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(OpenAIUsage)),
      Effect.scoped,
      Effect.mapError((error) => new UnavailableError({ message: `OpenAI usage is unavailable: ${error.message}` })),
    )
}

/**
 * MiniMax's M Plan, the subscription its coding-plan providers bill against. Each region has its own host, and the
 * console page that shows the member's usage.
 */
const minimaxPlans = [
  {
    id: "minimax-coding-plan",
    origin: "https://api.minimax.io",
    usageURL: "https://platform.minimax.io/console/usage",
  },
  {
    id: "minimax-cn-coding-plan",
    origin: "https://api.minimax.cn",
    usageURL: "https://platform.minimax.cn/console/usage",
  },
] as const

/** One model's share of the plan's quota, as MiniMax's quota endpoint describes it. */
const MiniMaxQuota = Schema.Struct({
  model_name: Schema.optional(Schema.String),
  start_time: Schema.optional(Schema.Finite),
  end_time: Schema.optional(Schema.Finite),
  remains_time: Schema.optional(Schema.Finite),
  weekly_start_time: Schema.optional(Schema.Finite),
  weekly_end_time: Schema.optional(Schema.Finite),
  weekly_remains_time: Schema.optional(Schema.Finite),
  current_interval_total_count: Schema.optional(Schema.Finite),
  current_interval_usage_count: Schema.optional(Schema.Finite),
  current_interval_remaining_percent: Schema.optional(Schema.Finite),
  current_weekly_total_count: Schema.optional(Schema.Finite),
  current_weekly_usage_count: Schema.optional(Schema.Finite),
  current_weekly_remaining_percent: Schema.optional(Schema.Finite),
})
const MiniMaxRemains = Schema.Struct({
  base_resp: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        status_code: Schema.optional(Schema.Finite),
        status_msg: Schema.optional(Schema.String),
      }),
    ),
  ),
  model_remains: Schema.optional(Schema.NullOr(Schema.Array(MiniMaxQuota))),
  data: Schema.optional(
    Schema.NullOr(Schema.Struct({ model_remains: Schema.optional(Schema.NullOr(Schema.Array(MiniMaxQuota))) })),
  ),
})

/** What one region's plan says about the key. */
type MiniMaxPlanAnswer =
  /** The windows of the plan the key belongs to. */
  | { readonly kind: "allowance"; readonly allowance: UsageLimits.Allowance }
  /** The key has no plan here: a pay-as-you-go key, or a plan that is not active. */
  | { readonly kind: "none" }
  /** The key does not serve this region. A MiniMax key belongs to one of them. */
  | { readonly kind: "rejected"; readonly providerID: Provider.ID; readonly message: string }
  | { readonly kind: "failed"; readonly providerID: Provider.ID; readonly error: UnavailableError }

/** What the quota endpoint says about the key it was asked with. */
type MiniMaxQuotaAnswer =
  /** The plan's windows. */
  | { readonly kind: "quota"; readonly quotas: readonly (typeof MiniMaxQuota.Type)[] }
  /** The key has no plan here. */
  | { readonly kind: "none" }
  /** The key does not serve this region. */
  | { readonly kind: "rejected"; readonly message: string }
  | { readonly kind: "failed"; readonly error: UnavailableError }

/**
 * The MiniMax M Plan allowance, from the plan's own quota endpoint. A pay-as-you-go key has no plan to show, and the
 * endpoint answers with a status code of its own rather than an HTTP error.
 */
function readMiniMax(integrations: Integration.Interface, http: HttpClient.HttpClient) {
  return Effect.gen(function* () {
    const results = yield* Effect.all(
      minimaxPlans.map((plan) =>
        Effect.result(
          readMiniMaxPlan(integrations, http, plan).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(10),
              orElse: () => Effect.fail(new UnavailableError({ message: "MiniMax usage timed out" })),
            }),
          ),
        ).pipe(Effect.map((result) => ({ plan, result }))),
      ),
      { concurrency: 2 },
    )
    const answers = results.flatMap(({ plan, result }) => {
      if (Result.isFailure(result))
        return [
          {
            kind: "failed",
            providerID: Provider.ID.make(plan.id),
            error: result.failure,
          } as const,
        ]
      return [result.success]
    })
    const allowances = answers.flatMap((answer) => (answer.kind === "allowance" ? [answer.allowance] : []))
    const failed = answers.flatMap((answer) => {
      if (answer.kind !== "failed") return []
      return [{ providerID: answer.providerID, error: answer.error }]
    })
    // A key belongs to one region, so the other region's rejection is not a failure of the plan. With no plan to show,
    // a rejected key is the news: it is no plan key for either region.
    const rejected = answers.filter((answer) => answer.kind === "rejected")
    if (allowances.length === 0 && failed.length === 0 && rejected.length > 0) {
      return {
        allowances,
        failed: rejected.flatMap((answer) =>
          answer.kind === "rejected"
            ? [
                {
                  providerID: answer.providerID,
                  error: new UnavailableError({ message: `MiniMax usage is unavailable: ${answer.message}` }),
                },
              ]
            : [],
        ),
      }
    }
    return { allowances, failed }
  })
}

function readMiniMaxPlan(
  integrations: Integration.Interface,
  http: HttpClient.HttpClient,
  plan: (typeof minimaxPlans)[number],
): Effect.Effect<MiniMaxPlanAnswer, UnavailableError> {
  return Effect.gen(function* () {
    const connection = yield* integrations.connection.active(Integration.ID.make(plan.id))
    if (!connection) return { kind: "none" } as const
    const credential = yield* integrations.connection
      .resolve(connection)
      .pipe(Effect.mapError((error) => new UnavailableError({ message: error.message })))
    if (!credential || credential.type !== "key") return { kind: "none" } as const
    const answer = yield* readMiniMaxQuota(http, plan.origin, credential.key)
    const providerID = Provider.ID.make(plan.id)
    if (answer.kind === "rejected") return { kind: "rejected", providerID, message: answer.message }
    if (answer.kind === "failed") return { kind: "failed", providerID, error: answer.error }
    if (answer.kind === "none") return { kind: "none" } as const
    const quota = pickMiniMaxQuota(answer.quotas)
    if (!quota) return { kind: "none" } as const
    const windows = [
      minimaxWindow("rolling", quota, "interval"),
      minimaxWindow("weekly", quota, "weekly"),
    ].filter((window) => window !== undefined)
    if (windows.length === 0) return { kind: "none" } as const
    return {
      kind: "allowance",
      allowance: {
        providerID,
        name: "MiniMax Token Plan",
        usageURL: plan.usageURL,
        windows,
      },
    } as const
  })
}

/**
 * MiniMax answers with a status code of its own: 1004 and 2049 are authentication, 2057 a key that is not a plan key,
 * and 2062 a plan that is not active.
 */
const minimaxRejected = [1004, 2049]
const minimaxNoPlan = [2057, 2062]
/** The plan's usage limit is reached; the answer still carries the windows. */
const minimaxExhausted = 2056

function readMiniMaxQuota(
  http: HttpClient.HttpClient,
  origin: string,
  key: string,
): Effect.Effect<MiniMaxQuotaAnswer, UnavailableError> {
  return HttpClient.withScope(http)
    .execute(
      HttpClientRequest.get(`${origin}/v1/token_plan/remains`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(key),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        // A region that does not serve the endpoint has no plan to show, and must not fail the other one.
        response.status === 404
          ? Effect.succeed<MiniMaxQuotaAnswer>({ kind: "none" })
          : HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(MiniMaxRemains)),
              Effect.flatMap(minimaxAnswer),
            ),
      ),
      Effect.scoped,
      Effect.mapError((error) =>
        error instanceof UnavailableError
          ? error
          : new UnavailableError({ message: `MiniMax usage is unavailable: ${error.message}` }),
      ),
    )
}

/** What the quota endpoint's answer says about the key it was asked with. */
function minimaxAnswer(body: typeof MiniMaxRemains.Type): Effect.Effect<MiniMaxQuotaAnswer, UnavailableError> {
  const status = body.base_resp?.status_code
  const message = body.base_resp?.status_msg ?? "unknown error"
  const quotas = body.data?.model_remains ?? body.model_remains ?? []
  // 2056 is an exhausted plan: it still reports the windows, with nothing left in them.
  if (status === 0 || (status === minimaxExhausted && quotas.length > 0)) return Effect.succeed({ kind: "quota", quotas })
  if (minimaxNoPlan.includes(status ?? 0)) return Effect.succeed({ kind: "none" })
  if (minimaxRejected.includes(status ?? 0)) return Effect.succeed({ kind: "rejected", message })
  return Effect.fail(new UnavailableError({ message: `MiniMax usage is unavailable: ${message}` }))
}

/** The chat model's share of the plan's quota: the general entry, or the first MiniMax model that has a window. */
function pickMiniMaxQuota(quotas: readonly (typeof MiniMaxQuota.Type)[] | undefined) {
  if (!quotas || quotas.length === 0) return undefined
  const name = (quota: typeof MiniMaxQuota.Type) => (quota.model_name ?? "").trim().toLowerCase()
  const hasWindow = (quota: typeof MiniMaxQuota.Type) =>
    minimaxWindow("rolling", quota, "interval") !== undefined || minimaxWindow("weekly", quota, "weekly") !== undefined
  return (
    quotas.find((quota) => name(quota) === "general" && hasWindow(quota)) ??
    quotas.find((quota) => name(quota).startsWith("minimax-m") && hasWindow(quota)) ??
    quotas.find(hasWindow)
  )
}

/**
 * One of the plan's windows: how much of it is used, and when it ends. The plan reports what is left of the window as a
 * percentage, and the counters behind it can be zero.
 */
function minimaxWindow(
  id: string,
  quota: typeof MiniMaxQuota.Type,
  period: "interval" | "weekly",
): UsageLimits.Window | undefined {
  const remaining = period === "interval" ? quota.current_interval_remaining_percent : quota.current_weekly_remaining_percent
  const end = period === "interval" ? quota.end_time : quota.weekly_end_time
  const start = period === "interval" ? quota.start_time : quota.weekly_start_time
  if (end === undefined) return undefined
  const percent = remaining !== undefined ? 100 - remaining : minimaxCountPercent(quota, period)
  if (percent === undefined) return undefined
  const windowSeconds = start !== undefined ? (epochMillis(end) - epochMillis(start)) / 1000 : undefined
  return {
    id,
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
    percent: Math.min(100, Math.max(0, percent)),
    limited: percent >= 100,
    resetsAt: epochMillis(end),
  }
}

/** The window's share used, from the counters the plan reports when it reports no percentage. */
function minimaxCountPercent(quota: typeof MiniMaxQuota.Type, period: "interval" | "weekly") {
  const total = period === "interval" ? quota.current_interval_total_count : quota.current_weekly_total_count
  const remaining = period === "interval" ? quota.current_interval_usage_count : quota.current_weekly_usage_count
  if (!total || total <= 0 || remaining === undefined) return undefined
  // MiniMax misnames the count: it is what is left of the window, not what was used of it.
  return ((total - remaining) / total) * 100
}

/** MiniMax counts the window's end in seconds or in milliseconds. */
function epochMillis(value: number) {
  return value < 1e12 ? value * 1000 : value
}

/** Every budget covering the member. Console refuses a service account's key with 403, and it has no budgets. */
function readBudgets(http: HttpClient.HttpClient, server: string, credential: Credential.Key | Credential.OAuth) {
  return ConsoleAccess.request(http, {
    url: `${server}/api/policies/current-budgets`,
    headers: ConsoleAccess.headers(credential),
  }).pipe(
    Effect.flatMap((response) =>
      response.status === 403
        ? Effect.succeed([])
        : HttpClientResponse.filterStatusOk(response).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(ConsoleBudget))),
            Effect.map((budgets) =>
              budgets.map((budget) => ({
                id: budget.ruleID,
                limit: Money.USD.make(budget.limitDollars),
                spent: Money.USD.make(budget.spentDollars),
                scope: budget.scope,
                per: budget.per,
                coverage: budget.coverage,
                models: budget.models.map((model) => ({
                  providerID: Provider.ID.make(model.providerID),
                  modelID: Model.ID.make(model.modelID),
                  name: model.name,
                  ...(model.spentDollars === undefined ? {} : { spent: Money.USD.make(model.spentDollars) }),
                })),
                vendors: budget.vendors.map((vendor) => vendor.name),
                ...(budget.inputPriceAtLeast === undefined
                  ? {}
                  : { inputPriceAtLeast: Money.USDPerMillionTokens.make(budget.inputPriceAtLeast) }),
                picked: budget.picked,
                shared: budget.shared,
                resetsAt: budget.resetsAt.getTime(),
              })),
            ),
          ),
    ),
    Effect.scoped,
    Effect.mapError(
      (error) => new UnavailableError({ message: `OpenCode Console budgets are unavailable: ${error.message}` }),
    ),
  )
}

/**
 * The Go allowance, from the inference API that shares the Console's origin. Go refuses (403) a workspace the member
 * doesn't subscribe to Go in, which has no allowance to show.
 */
function readGo(
  http: HttpClient.HttpClient,
  server: string,
  credential: Credential.Key | Credential.OAuth,
  workspaceID: string,
) {
  return HttpClient.withScope(http)
    .execute(
      HttpClientRequest.get(`${new URL(server).origin}/zen/go/v1/usage`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(credential.type === "oauth" ? credential.access : credential.key),
        HttpClientRequest.setHeader("x-opencode-org-id", workspaceID),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        response.status === 403
          ? Effect.succeed(undefined)
          : HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(GoUsage)),
              Effect.map((body) => ({
                providerID: Provider.ID.make("opencode-go"),
                name: "OpenCode Go",
                windows: [
                  meter("rolling", body.usage.rolling),
                  meter("weekly", body.usage.weekly),
                  meter("monthly", body.usage.monthly),
                ],
              })),
            ),
      ),
      Effect.scoped,
      Effect.mapError(
        (error) => new UnavailableError({ message: `OpenCode Go usage is unavailable: ${error.message}` }),
      ),
    )
}

function meter(id: string, value: typeof GoMeter.Type) {
  return {
    id,
    percent: value.percent,
    limited: value.status === "rate-limited",
    resetsAt: value.resetsAt.getTime(),
  }
}

function rateLimitWindows(id: string, limit: typeof OpenAIRateLimit.Type, name?: string) {
  return (["primary", "secondary"] as const).flatMap((slot) => {
    const window = limit[`${slot}_window`]
    return window
      ? [
          {
            id: `${id}-${slot}`,
            ...(name === undefined ? {} : { name }),
            windowSeconds: window.limit_window_seconds,
            percent: window.used_percent,
            limited: window.used_percent >= 100,
            resetsAt: window.reset_at * 1000,
          },
        ]
      : []
  })
}
