export * as AcpBackend from "./backend.js"

import type { Model } from "@opencode/schema/model"
import type { Client } from "@agentclientprotocol/sdk"
import type { HarnessPolicy, REJECT_EFFECT_APPROVAL_MODE } from "@opencode/schema/harness-policy"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option } from "effect"
import type { connect } from "#acp-connection"
import type { ListCommand } from "./connection.js"
import { Flag } from "../../flag.js"
import { antigravityBackend } from "../../plugin/provider/antigravity/backend.js"
import { codexBackend } from "./codex.js"
import { Provider } from "../../provider.js"
import type { ToolAdapter } from "./tool.js"
import type { PolicyEvidence } from "./policy-evidence.js"

export type Peer = Omit<Awaited<ReturnType<typeof connect>>, "session" | "setConfig" | "extension"> & {
  readonly legacy?: boolean
  readonly select?: (id: string) => Promise<void>
}

type Target = {
  readonly modelID?: string
  readonly onContextLimit?: (size: number) => Effect.Effect<void>
}

type ConnectExisting = (cwd: string, client: Client, signal: AbortSignal, sessionId: string) => Promise<Peer>

export interface ExistingDescriptor {
  readonly id: string
  readonly name: string
  readonly providerID: Provider.ID
  readonly flag?: Flag.Key
  // Opt in only when opening never creates a replacement or prompts, and load replay ends before dispatch.
  readonly connectExisting?: ConnectExisting
  // Trusted read-only verification must prove the exact binding for this
  // Location. A protocol's ability to read an ID is not proof of membership.
  // A getter can expose it only while the operator configuration is valid.
  readonly verifyRead?: (cwd: string, signal: AbortSignal, sessionId: string) => Promise<void>
  // Optional non-spawning availability check. Negotiated qualification still happens on open.
  readonly existingAvailable?: () => boolean
  // Code-only approval for exactly initialize + list, independent of restore/send.
  readonly listing?: (cwd: string) => ListCommand | undefined
  // Code-only qualification. Read the current launcher/config revision without
  // starting a peer; verify the evidence from the exact peer used to dispatch.
  // With cachedOnly, an executable digest cache miss must fail qualification.
  readonly firstSendPolicy?: (
    cwd: string,
    options?: { readonly cachedOnly?: true; readonly interactiveApprovals?: boolean },
  ) =>
    | {
        readonly policy: typeof HarnessPolicy.Type
        readonly approvalMode?: typeof REJECT_EFFECT_APPROVAL_MODE
        // Capture the qualified launcher/config for this revision. Use only
        // the exact resume-only transport; the ordinary opener is not reused.
        readonly connectExisting: ConnectExisting
        readonly verify: (evidence: PolicyEvidence) => boolean
      }
    | undefined
  readonly firstSendFlag?: Flag.Key
}

export interface Descriptor extends ExistingDescriptor {
  readonly command: readonly [string, ...string[]]
  readonly connect: (...args: Parameters<typeof connect>) => Promise<Peer>
  readonly loadTools: () => Promise<ToolAdapter>
  readonly resolve: (available: readonly Model.Info[], model: Model.Ref, directory: string) => Target | undefined
  readonly unavailable?: (model: Model.Ref) => string
}

export interface Interface {
  readonly existing: (flags: Flag.Interface) => Effect.Effect<readonly ExistingDescriptor[]>
  readonly get: (
    providerID: Provider.ID,
    flags?: Option.Option<Flag.Interface>,
    modelPackage?: string,
  ) => Effect.Effect<Descriptor | undefined>
  readonly has: (
    providerID: Provider.ID,
    flags?: Option.Option<Flag.Interface>,
    modelPackage?: string,
  ) => Effect.Effect<boolean>
}

type Registered = Descriptor | (ExistingDescriptor & { readonly restoreOnly: true })
export const builtins: readonly Registered[] = [antigravityBackend, codexBackend]

export class Service extends Context.Service<Service, Interface>()("@opencode/AcpBackend") {}

export const layer = (backends: readonly Registered[] = builtins) => {
  const byProvider = new Map(backends.map((backend) => [backend.providerID, backend]))
  if (byProvider.size !== backends.length || new Set(backends.map((backend) => backend.id)).size !== backends.length)
    throw new Error("ACP backend and provider IDs must be unique")
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const providers = yield* Effect.serviceOption(Provider.Service)
      const get = Effect.fnUntraced(function* (
        providerID: Provider.ID,
        flags?: Option.Option<Flag.Interface>,
        modelPackage?: string,
      ) {
        const backend = byProvider.get(providerID)
        if (!backend || "restoreOnly" in backend || modelPackage) return undefined
        if (backend.flag && flags && Option.isSome(flags) && !(yield* flags.value.enabled(backend.flag)))
          return undefined
        if (Option.isSome(providers)) {
          const provider = yield* providers.value.get(providerID)
          // Built-in ACP providers register with an empty package; custom providers with the same ID keep their package.
          if (provider && provider.package !== "") return undefined
        }
        return backend
      })
      return Service.of({
        existing: (flags) =>
          Effect.gen(function* () {
            if (Option.isNone(providers)) return []
            const available = new Set(
              (yield* providers.value.available())
                .filter((provider) => provider.package === "")
                .map((provider) => provider.id),
            )
            return yield* Effect.filter(backends, (backend) => {
              if (
                !(backend.listing || backend.connectExisting || backend.verifyRead) ||
                !available.has(backend.providerID) ||
                backend.existingAvailable?.() === false
              )
                return Effect.succeed(false)
              return backend.flag ? flags.enabled(backend.flag) : Effect.succeed(true)
            })
          }),
        get,
        has: (providerID, flags, modelPackage) =>
          get(providerID, flags, modelPackage).pipe(Effect.map((backend) => backend !== undefined)),
      })
    }),
  )
}

export const node = makeLocationNode({ service: Service, layer: layer(), deps: [Provider.node] })
