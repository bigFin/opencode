export * as Voice from "./voice.js"

import { type AIError } from "@opencode/ai/effect"
import {
  Realtime,
  type RealtimeDataChannel,
  type RealtimeEngine,
  type RealtimeSession,
  type RealtimeTransport,
  type RealtimeTransportInput,
  type RealtimeTransportType,
} from "@opencode/ai/experimental"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient } from "effect/http"
import { Credential } from "./credential.js"
import { AIHttpClient, aiHttpClient } from "./effect/app-node-platform.js"
import { Integration } from "./integration.js"
import { Model } from "./model.js"
import { ModelsDev } from "./models-dev.js"
import { Provider } from "./provider.js"

export interface ModelInfo {
  readonly model: string
  readonly name: string
  readonly engine: string
  readonly provider: string
  readonly transports: readonly RealtimeTransportType[]
  readonly dataChannel?: RealtimeDataChannel
  readonly available: boolean
}

export interface Models {
  readonly models: readonly ModelInfo[]
  readonly default?: string
}

export interface SessionInput {
  readonly model: string
  readonly session?: RealtimeSession
  readonly transport: RealtimeTransportInput
}

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()("Voice.InvalidRequestError", {
  message: Schema.String,
}) {}

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("Voice.UnavailableError", {
  message: Schema.String,
  service: Schema.optional(Schema.String),
}) {}

export type Error = InvalidRequestError | UnavailableError

export interface Interface {
  readonly models: () => Effect.Effect<Models>
  readonly session: (input: SessionInput) => Effect.Effect<RealtimeTransport, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Voice") {}

type Offer = {
  readonly engine: RealtimeEngine
  readonly provider: string
  readonly connection?: Integration.Info["connections"][number]
  readonly model?: Model.Info
  readonly providerInfo?: Provider.Info
  readonly custom: boolean
  readonly info: ModelInfo
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* AIHttpClient
    const integrations = yield* Integration.Service
    const modelService = yield* Model.Service
    const modelsDev = yield* ModelsDev.Service
    const providerService = yield* Provider.Service

    // Integration lists the active credential first, then newer stored credentials, then non-empty env vars.
    const findConnection = (provider: string, methods: readonly string[] = ["key"]) =>
      integrations
        .get(Integration.ID.make(provider))
        .pipe(
          Effect.map((info) => info?.connections.find((item) => item.type === "env" || methods.includes(item.method))),
        )

    // Where an engine's sessions start: its provider with the server's key or, for GPT-Live without an OpenAI key,
    // OpenCode's hosted GPT-Live with the server's OpenCode Console connection, whose sign-in works as well as a key.
    const source = Effect.fnUntraced(function* (engine: RealtimeEngine) {
      const connection = yield* findConnection(engine.provider)
      if (connection) return { provider: engine.provider, connection }
      if (engine.id !== "openai-live") return undefined
      const hosted = yield* findConnection(openCodeLive.provider, ["key", "oauth"])
      return hosted && { provider: openCodeLive.provider, connection: hosted }
    })

    // Each engine's voice models from the provider that would start them, newest first, along with explicitly
    // configured realtime models (e.g. Azure Foundry GPT-Live deployments) qualified as `provider/model` so they never
    // shadow or hijack bare OpenAI/Console IDs.
    const offered = Effect.fnUntraced(function* () {
      const catalog = yield* modelsDev.get()
      const realtime = yield* modelService.available(["realtime"])
      const allProviders = yield* providerService.all()
      const providerByID = new Map(allProviders.map((item) => [item.id, item]))
      const configuredOffers: Offer[] = []
      const configuredModels = new Set<Model.Info>()

      for (const model of realtime) {
        const cfg = model.realtime
        if (!cfg) continue
        const engine = Realtime.engines.find((item) => item.id === cfg.protocol)
        if (!engine) continue
        const providerInfo = providerByID.get(model.providerID)
        const transports = resolveTransports(engine, cfg.transports)
        const integrationID = providerInfo?.integrationID ?? model.providerID
        const methods = integrationID === openCodeLive.provider ? ["key", "oauth"] : ["key"]
        const connection = yield* findConnection(integrationID, methods)
        const endpoint = configuredEndpoint(engine, model, providerInfo)
        const needsExplicitEndpoint = model.providerID !== engine.provider
        const available = transports.length > 0 && connection !== undefined && (!needsExplicitEndpoint || endpoint !== undefined)
        // Only register as a qualified custom offer when this model is not already a built-in provider's bare voice.
        if (model.providerID !== engine.provider && model.providerID !== openCodeLive.provider) {
          configuredModels.add(model)
        }
        configuredOffers.push({
          engine,
          provider: model.providerID,
          connection,
          model,
          providerInfo,
          custom: true,
          info: {
            model: `${model.providerID}/${model.id}`,
            name: model.name,
            engine: engine.id,
            provider: model.providerID,
            transports,
            ...(cfg.dataChannel ? { dataChannel: cfg.dataChannel } : {}),
            available,
          },
        })
      }

      const builtIns = yield* Effect.forEach(Realtime.engines, (engine) =>
        source(engine).pipe(
          Effect.map((found): Offer[] => {
            const provider = found?.provider ?? engine.provider
            const providerInfo = providerByID.get(Provider.ID.make(provider))
            const voices = (catalog.find((item) => item.info.id === provider)?.voices ?? []).filter(
              (voice) => voice.api === engine.api,
            )
            const offer = (info: { readonly model: string; readonly name: string }, model?: Model.Info): Offer => ({
              engine,
              provider,
              connection: found?.connection,
              model,
              providerInfo,
              custom: false,
              info: {
                ...info,
                engine: engine.id,
                provider,
                transports: engine.transports,
                ...(model?.realtime?.dataChannel ? { dataChannel: model.realtime.dataChannel } : {}),
                available: !!found,
              },
            })
            if (!found)
              return voices
                .toSorted((a, b) => b.releaseDate.localeCompare(a.releaseDate))
                .map((voice) => offer({ model: voice.id, name: voice.name }))
            return realtime
              .filter(
                (model) =>
                  !configuredModels.has(model) &&
                  model.providerID === provider &&
                  voices.some((voice) => voice.id === model.modelID),
              )
              .map((model) => offer({ model: model.id, name: model.name }, model))
          }),
        ),
      )

      // Keep built-in pre-negotiated offers ahead of in-band custom offers so unmodified legacy clients retain their
      // working default when both Console/OpenAI and an in-band provider like Azure are configured.
      return [
        ...builtIns.flat(),
        ...configuredOffers.filter((item) => item.info.available),
        ...configuredOffers.filter((item) => !item.info.available),
      ]
    })

    const models = Effect.fn("Voice.models")(function* () {
      const list = (yield* offered()).map((item) => item.info)
      const first = list.find((item) => item.available)?.model
      return first ? { models: list, default: first } : { models: list }
    })

    const session = Effect.fn("Voice.session")(function* (input: SessionInput) {
      const list = yield* offered()
      const offer = list.find((item) => item.info.model === input.model)
      if (!offer)
        return yield* new InvalidRequestError({
          message: `Unsupported voice model: ${input.model}. This server lists ${list.map((item) => item.info.model).join(", ") || "none"}.`,
        })

      // Validate transport and data-channel compatibility BEFORE resolving credentials or hitting upstream.
      if (!offer.info.transports.includes(input.transport.type))
        return yield* new InvalidRequestError({
          message: `${input.model} only supports ${offer.info.transports.join(", ") || "no"} transport`,
        })
      if (offer.info.dataChannel === "in-band" && input.transport.type === "webrtc" && input.transport.dcid !== undefined)
        return yield* new InvalidRequestError({
          message:
            "This voice model requires in-band WebRTC data channel negotiation (dcid is not supported); please update your OpenCode client.",
        })

      const engine = offer.engine
      const credential = offer.connection
        ? yield* integrations.connection
            .resolve(offer.connection)
            .pipe(Effect.mapError((error) => new UnavailableError({ service: offer.provider, message: error.message })))
        : undefined

      const access =
        credential &&
        (offer.custom
          ? customSessionAccess(offer, credential)
          : sessionAccess(offer.provider, credential, offer.model))
      if (access === undefined)
        return yield* new UnavailableError({
          service: offer.custom ? offer.provider : engine.provider,
          message: offer.custom
            ? missingCustomMessage(offer)
            : engine.id === "openai-live"
              ? missingLiveKeyMessage
              : missingKeyMessage[engine.provider],
        })

      return yield* Realtime.connect({
        engine,
        model: offer.model?.modelID ?? input.model,
        session: input.session,
        transport: input.transport,
        ...(offer.info.dataChannel ? { dataChannel: offer.info.dataChannel } : {}),
        ...(offer.model?.realtime?.delegationModel ? { delegationModel: offer.model.realtime.delegationModel } : {}),
        ...access,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(
          (error: AIError): Error =>
            error.reason._tag === "InvalidRequest" || error.reason._tag === "UnsupportedOperation"
              ? new InvalidRequestError({ message: error.message })
              : new UnavailableError({ message: error.message, service: offer.provider }),
        ),
      )
    })

    return Service.of({ models, session })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, Model.node, ModelsDev.node, Provider.node, aiHttpClient],
})

/** OpenCode hosts GPT-Live on its OpenAI account, billed to the workspace whose credential starts a session. */
const openCodeLive = { provider: "opencode" } as const

const resourceNamePattern = /^[a-zA-Z0-9-]+$/

const builtInDefaultHosts: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  xai: "https://api.x.ai/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
}

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const azureResourceEndpoint = (resourceName: string | undefined) =>
  resourceName && resourceNamePattern.test(resourceName)
    ? `https://${resourceName}.openai.azure.com/openai/v1`
    : undefined

const configuredEndpoint = (
  engine: RealtimeEngine,
  model: Model.Info | undefined,
  provider: Provider.Info | undefined,
  credential?: Credential.Value,
) => {
  const providerURL = nonEmptyString(provider?.settings?.baseURL)
  const modelURL = nonEmptyString(model?.settings?.baseURL)
  const isCustomProvider = model !== undefined && model.providerID !== engine.provider
  const defaultHost = builtInDefaultHosts[engine.provider]
  // Prevent a custom provider with `canonical: "openai"` and no explicit endpoint from inheriting api.openai.com.
  const explicitModelURL =
    modelURL && (!isCustomProvider || providerURL !== undefined || modelURL.replace(/\/+$/, "") !== defaultHost)
      ? modelURL
      : undefined
  const explicit = explicitModelURL ?? providerURL
  if (explicit) return explicit
  const resource =
    nonEmptyString(credential?.metadata?.resourceName) ??
    nonEmptyString(model?.settings?.resourceName) ??
    nonEmptyString(provider?.settings?.resourceName)
  return azureResourceEndpoint(resource)
}

const resolveTransports = (
  engine: RealtimeEngine,
  configured: readonly RealtimeTransportType[] | undefined,
): readonly RealtimeTransportType[] =>
  configured === undefined ? engine.transports : engine.transports.filter((item) => configured.includes(item))

const customSessionAccess = (offer: Offer, credential: Credential.Value) => {
  const baseURL = configuredEndpoint(offer.engine, offer.model, offer.providerInfo, credential)
  if (offer.provider !== offer.engine.provider && baseURL === undefined) return undefined
  const headers = offer.model?.headers
  if (offer.provider === openCodeLive.provider) {
    if (credential.type === "external" || baseURL === undefined) return undefined
    const orgID = credential.metadata?.orgID
    const mergedHeaders = typeof orgID === "string" ? { ...headers, "x-opencode-org-id": orgID } : headers
    return {
      apiKey: Redacted.make(credential.type === "oauth" ? credential.access : credential.key),
      baseURL,
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
    }
  }
  if (credential.type !== "key") return undefined
  return {
    apiKey: Redacted.make(credential.key),
    ...(baseURL ? { baseURL } : {}),
    ...(headers ? { headers } : {}),
  }
}

const missingCustomMessage = (offer: Offer) =>
  `Voice model "${offer.info.model}" needs an API key (stored key or provider env variable) and endpoint configured for provider "${offer.provider}".`

/**
 * What a credential starts a session with: a provider's API key on its own API, or an OpenCode Console API key or
 * account sign-in on OpenCode's hosted GPT-Live, at the model's URL, for the workspace the sign-in chose.
 */
const sessionAccess = (provider: string, credential: Credential.Value, model: Model.Info | undefined) => {
  if (provider !== openCodeLive.provider)
    return credential.type === "key" ? { apiKey: Redacted.make(credential.key) } : undefined
  const baseURL = model?.settings?.baseURL
  if (credential.type === "external" || typeof baseURL !== "string") return undefined
  const orgID = credential.metadata?.orgID
  return {
    apiKey: Redacted.make(credential.type === "oauth" ? credential.access : credential.key),
    baseURL,
    ...(typeof orgID === "string" ? { headers: { "x-opencode-org-id": orgID } } : {}),
  }
}

const missingLiveKeyMessage =
  "GPT-Live needs an OpenAI API key (a stored key or OPENAI_API_KEY) or an OpenCode Console connection on the server. ChatGPT sign-in can't start voice sessions."

const missingKeyMessage = {
  openai:
    "Voice needs an OpenAI API key on the server (a stored key or OPENAI_API_KEY). ChatGPT sign-in can't start voice sessions.",
  xai: "Voice needs an xAI API key on the server (a stored key or XAI_API_KEY).",
  google:
    "Voice needs a Google API key on the server (a stored key, GEMINI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, or GOOGLE_API_KEY).",
} as const
