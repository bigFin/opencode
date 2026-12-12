import { Clock, Effect, Redacted, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { RequestExecutor } from "../route/executor.js"
import { AIError, InvalidProviderOutputError, InvalidRequestError, type RequestTimeout } from "../schema/index.js"
import { encodeJson } from "../utils/json.js"

const OPENAI_BASE_URL = "https://api.openai.com/v1"
const XAI_BASE_URL = "https://api.x.ai/v1"
const GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"

export type RealtimeTransportInput =
  | { readonly type: "webrtc"; readonly sdp: string; readonly dcid?: number }
  | { readonly type: "websocket" }

export type RealtimeTransportType = RealtimeTransportInput["type"]

export type RealtimeTransport =
  | { readonly type: "webrtc"; readonly sdp: string }
  | { readonly type: "websocket"; readonly url: string; readonly token: string; readonly expiresAt: number }

export type RealtimeSession = Readonly<Record<string, unknown>>

export type RealtimeAuth = "ephemeral" | "none" | "direct"

export type RealtimeDataChannel = "pre-negotiated" | "in-band"

export interface RealtimeConnectInput {
  readonly engine: RealtimeEngine
  readonly model: string
  readonly apiKey: Redacted.Redacted
  /** Where a realtime session starts, overriding the engine's default upstream host. */
  readonly baseURL?: string
  /** Headers that host needs besides the API key, such as OpenCode's workspace. */
  readonly headers?: Readonly<Record<string, string>>
  /** How a GPT-Live WebRTC call negotiates its `oai-events` data channel (`pre-negotiated` by default; `in-band` omits `dcid`). */
  readonly dataChannel?: RealtimeDataChannel
  /** Optional deployment/model override for `session.delegation.responses.model` on GPT-Live sessions. */
  readonly delegationModel?: string
  readonly timeout?: RequestTimeout
  readonly session?: RealtimeSession
  readonly transport: RealtimeTransportInput
}

// The voice APIs this package speaks, by provider and models.dev API. Which models they start comes from models.dev.
export const engines = [
  { id: "openai-live", provider: "openai", api: "live", transports: ["webrtc"] },
  { id: "openai-realtime", provider: "openai", api: "realtime", transports: ["webrtc", "websocket"] },
  { id: "xai-realtime", provider: "xai", api: "realtime", transports: ["websocket"] },
  { id: "gemini-live", provider: "google", api: "bidi-generate-content", transports: ["websocket"] },
] as const

export type RealtimeEngine = (typeof engines)[number]

export const connect = Effect.fn("Realtime.connect")(function* (input: RealtimeConnectInput) {
  const resolved = input.engine
  if (!resolved.transports.some((type) => type === input.transport.type))
    return yield* invalidRequest(`${input.model} only supports ${resolved.transports.join(", ")} transport`)
  const session = applyDelegationModel({ ...input.session, model: input.model }, input.delegationModel)

  switch (resolved.id) {
    case "openai-live": {
      if (input.dataChannel === "in-band" && input.transport.type === "webrtc" && input.transport.dcid !== undefined)
        return yield* invalidRequest(
          "This voice model requires in-band WebRTC data channel negotiation (dcid is not supported); please update your OpenCode client.",
        )
      const transport =
        input.dataChannel === "in-band" && input.transport.type === "webrtc"
          ? { type: "webrtc" as const, sdp: input.transport.sdp }
          : input.transport
      const baseURL = normalizeBaseURL(input.baseURL ?? OPENAI_BASE_URL)
      const data = yield* post(
        resolved.id,
        `${baseURL}/live/sessions`,
        input.apiKey,
        { session, transport },
        LiveSessionResponse,
        { headers: input.headers, timeout: input.timeout },
      )
      return { type: "webrtc" as const, sdp: data.transport.sdp }
    }
    case "openai-realtime": {
      const baseURL = normalizeBaseURL(input.baseURL ?? OPENAI_BASE_URL)
      if (input.transport.type === "websocket")
        return yield* clientSecret(
          resolved.id,
          baseURL,
          input.model,
          input.apiKey,
          {
            expires_after: { anchor: "created_at", seconds: 60 },
            session,
          },
          { headers: input.headers, timeout: input.timeout },
        )
      const form = new FormData()
      form.append("sdp", input.transport.sdp)
      form.append("session", encodeJson(session))
      const query = input.transport.dcid === undefined ? "" : `?dcid=${input.transport.dcid}`
      const sdp = yield* post(
        resolved.id,
        `${baseURL}/realtime/calls${query}`,
        input.apiKey,
        form,
        Schema.String,
        { headers: input.headers, timeout: input.timeout },
      )
      return { type: "webrtc" as const, sdp }
    }
    case "xai-realtime": {
      const baseURL = normalizeBaseURL(input.baseURL ?? XAI_BASE_URL)
      return yield* clientSecret(
        resolved.id,
        baseURL,
        input.model,
        input.apiKey,
        {
          expires_after: { seconds: 60 },
        },
        { headers: input.headers, timeout: input.timeout },
      )
    }
    case "gemini-live": {
      const baseURL = normalizeBaseURL(input.baseURL ?? GOOGLE_BASE_URL)
      const wsBase = baseURL.replace(/^http/, "ws").replace(/\/v1(?:alpha|beta)$/, "")
      const now = yield* Clock.currentTimeMillis
      const expiresAt = now + 60_000
      const data = yield* post(
        resolved.id,
        `${baseURL}/auth_tokens`,
        input.apiKey,
        {
          uses: 1,
          expireTime: new Date(now + 30 * 60_000).toISOString(),
          newSessionExpireTime: new Date(expiresAt).toISOString(),
          bidiGenerateContentSetup: { ...input.session, model: `models/${input.model}` },
        },
        AuthTokenResponse,
        { authHeader: "x-goog-api-key", headers: input.headers, timeout: input.timeout },
      )
      return {
        type: "websocket" as const,
        url: `${wsBase}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained`,
        token: data.name,
        expiresAt: Math.floor(expiresAt / 1000),
      }
    }
  }
})

export const Realtime = {
  engines,
  connect,
} as const

const LiveSessionResponse = Schema.fromJsonString(
  Schema.Struct({
    transport: Schema.Struct({ sdp: Schema.String }),
  }),
)

// xAI's ephemeral-token docs (https://docs.x.ai/developers/model-capabilities/audio/ephemeral-tokens)
// document the request body (`{ expires_after: { seconds } }`, no `anchor` or `session`) but not the response payload; we assume
// it mirrors OpenAI's `{ value, expires_at }` response shape.
const ClientSecretResponse = Schema.fromJsonString(
  Schema.Struct({
    value: Schema.String,
    expires_at: Schema.Number,
  }),
)

const AuthTokenResponse = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
  }),
)

const invalidRequest = (message: string) => new AIError({ reason: new InvalidRequestError({ message }) })

const normalizeBaseURL = (url: string) => url.replace(/\/+$/, "")

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const applyDelegationModel = (
  session: Record<string, unknown>,
  delegationModel: string | undefined,
): Record<string, unknown> => {
  if (!delegationModel) return session
  const delegation = session.delegation
  if (!isPlainObject(delegation) || delegation.type !== "responses") return session
  const responses = delegation.responses
  if (!isPlainObject(responses)) return session
  return {
    ...session,
    delegation: {
      ...delegation,
      responses: {
        ...responses,
        model: delegationModel,
      },
    },
  }
}

const post = <A>(
  route: string,
  url: string,
  apiKey: Redacted.Redacted,
  body: Record<string, unknown> | FormData,
  response: Schema.Codec<A, string>,
  options: {
    readonly authHeader?: string
    readonly headers?: Readonly<Record<string, string>>
    readonly timeout?: RequestTimeout
  } = {},
) =>
  Effect.gen(function* () {
    const executor = yield* RequestExecutor.current
    const res = yield* RequestExecutor.withTimeout(
      executor.execute,
      options.timeout,
    )(
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders(options.headers ?? {}),
        options.authHeader
          ? HttpClientRequest.setHeader(options.authHeader, Redacted.value(apiKey))
          : HttpClientRequest.bearerToken(apiKey),
        body instanceof FormData
          ? HttpClientRequest.bodyFormData(body)
          : HttpClientRequest.bodyText(encodeJson(body), "application/json"),
      ),
    )
    const http = RequestExecutor.responseHttp(res)
    const fail = (message: string, cause?: unknown, raw?: string) =>
      new AIError({ reason: new InvalidProviderOutputError({ route, message, body: raw, http, cause }) })
    const text = yield* RequestExecutor.responseText(res)
    return yield* Schema.decodeEffect(response)(text).pipe(
      Effect.mapError((cause) => fail(`${route} returned an invalid response`, cause, text)),
    )
  })

const clientSecret = (
  route: string,
  baseURL: string,
  model: string,
  apiKey: Redacted.Redacted,
  body: Record<string, unknown>,
  options: {
    readonly headers?: Readonly<Record<string, string>>
    readonly timeout?: RequestTimeout
  } = {},
) =>
  post(route, `${baseURL}/realtime/client_secrets`, apiKey, body, ClientSecretResponse, options).pipe(
    Effect.map(
      (data): RealtimeTransport => ({
        type: "websocket",
        url: `${baseURL.replace(/^http/, "ws")}/realtime?model=${encodeURIComponent(model)}`,
        token: data.value,
        expiresAt: data.expires_at,
      }),
    ),
  )
