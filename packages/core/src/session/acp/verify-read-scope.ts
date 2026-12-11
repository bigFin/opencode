import { Option, Schema } from "effect"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { object, passiveExchange } from "./passive-transport.js"
import { RestoreRejection } from "./restore-rejection.js"

const capability = { version: 1 } as const
const decodePin = Schema.decodeUnknownOption(
  Schema.Struct({
    protocolVersion: Schema.Literal(1),
    agentInfo: Schema.Struct({
      name: Schema.Literal("@agentclientprotocol/codex-acp"),
      version: Schema.Literal("2.13.0"),
    }),
    _meta: Schema.Struct({ codexSessionReadScope: Schema.Unknown }),
  }),
)
const decodeCapability = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Literal(capability.version) }))
const decodeSuccess = Schema.decodeUnknownOption(Schema.Struct({ verified: Schema.Literal(true) }))
// Connection-level display status, never authorization or scope evidence.
const auth = {
  "_auth/status_update": Schema.decodeUnknownOption(
    Schema.Struct({
      authStatus: Schema.Struct({ kind: Schema.Literal("none"), label: Schema.String }),
    }),
  ),
  "auth/status_update": Schema.decodeUnknownOption(
    Schema.Struct({
      state: Schema.Literals(["not_required", "unauthenticated"]),
    }),
  ),
} as const
const exact = { onExcessProperty: "error" } as const
const refused = () => new RestoreRejection("refused", "ACP could not verify the exact session scope")

const decodeStatusAdvertisement = Schema.decodeUnknownOption(
  Schema.Struct({ agentCapabilities: Schema.Struct({ _meta: Schema.Struct({ authStatus: Schema.Unknown }) }) }),
)
function gatewayStatus(providerID: string) {
  // Codex ACP 2.13.0 AuthStatusMeta.ts: gatewayStatus / toAcpAuthStatus.
  // Only the named provider form used by the qualified fixture is permitted.
  const label = Schema.Literal("Custom model gateway")
  const provider = Schema.Literal(providerID)
  return {
    "_auth/status_update": Schema.decodeUnknownOption(
      Schema.Struct({ authStatus: Schema.Struct({ kind: Schema.Literal("gateway"), label, detail: provider }) }),
    ),
    "auth/status_update": Schema.decodeUnknownOption(
      Schema.Struct({
        state: Schema.Literal("authenticated"),
        accounts: Schema.Tuple([Schema.Struct({ label, active: Schema.Literal(true), description: provider })]),
      }),
    ),
  } as const
}

// A trusted descriptor must supply the qualified launcher. The wire pin and
// opt-in ack alone confer no trust. Success is point-in-time indexed scope
// evidence only, not history access, a writer lease, or send permission.
export async function verifyReadScope(
  command: readonly [string, ...string[]],
  cwd: string,
  sessionId: string,
  signal: AbortSignal,
  gateway?: { readonly providerID: string },
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (
    !sessionId ||
    sessionId !== sessionId.trim() ||
    !sessionId.isWellFormed() ||
    sessionId.includes("\0") ||
    Buffer.byteLength(sessionId) > 4096 ||
    !path.isAbsolute(cwd) ||
    !cwd.isWellFormed() ||
    cwd.includes("\0") ||
    signal.aborted
  )
    throw refused()
  const canonical = await realpath(cwd).catch(() => undefined)
  // Do not silently change the bound Location to the target of a symlink.
  if (canonical !== cwd || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw refused()
  const providerID = gateway?.providerID
  if (
    providerID !== undefined &&
    (providerID.length > 64 || !/^[A-Za-z0-9]/.test(providerID) || /[^A-Za-z0-9._-]/.test(providerID))
  )
    throw refused()
  let initialized = false
  let allowedGateway: ReturnType<typeof gatewayStatus> | undefined
  let statusClass: "logged-out" | "gateway" | undefined
  const statuses = new Set<string>()
  await passiveExchange({
    command,
    cwd,
    signal,
    env,
    failed: refused,
    uniqueFields: true,
    initialize: { protocolVersion: 1, clientCapabilities: { _meta: { codexSessionReadScope: capability } } },
    frame(frame, { requested }) {
      if (!initialized) {
        if (frame.id !== 1 || "method" in frame || "params" in frame || !("result" in frame)) throw refused()
        const pin = decodePin(frame.result)
        if (Option.isNone(pin) || Option.isNone(decodeCapability(pin.value._meta.codexSessionReadScope, exact)))
          throw refused()
        if (providerID !== undefined) {
          const status = decodeStatusAdvertisement(frame.result)
          if (Option.isSome(status)) {
            const marker = status.value.agentCapabilities._meta.authStatus
            if (object(marker) && Object.keys(marker).length === 0) allowedGateway = gatewayStatus(providerID)
          }
        }
        initialized = true
        return { method: "_session/verifyReadScope", params: { sessionId, cwd } }
      }
      if ("method" in frame) {
        const method = frame.method
        if (
          "id" in frame ||
          "result" in frame ||
          !object(frame.params) ||
          (method !== "_auth/status_update" && method !== "auth/status_update") ||
          statuses.has(method)
        )
          throw refused()
        const kind =
          auth[method](frame.params, exact)._tag === "Some"
            ? "logged-out"
            : allowedGateway?.[method](frame.params, exact)._tag === "Some"
              ? "gateway"
              : undefined
        if (!kind || (statusClass && statusClass !== kind)) throw refused()
        statusClass = kind
        statuses.add(method)
        return
      }
      if (
        !requested ||
        frame.id !== 2 ||
        "params" in frame ||
        !("result" in frame) ||
        Option.isNone(decodeSuccess(frame.result, exact))
      )
        throw refused()
      return "complete"
    },
  })
}
