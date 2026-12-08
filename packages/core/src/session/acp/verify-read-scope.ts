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
// Only the pinned fixture's logged-out, connection-level status messages
// are allowed. Discard them; do not expose identity or status text.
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

// A trusted descriptor must supply the qualified launcher. The wire pin and
// opt-in ack alone confer no trust. Success is point-in-time indexed scope
// evidence only, not history access, a writer lease, or send permission.
export async function verifyReadScope(
  command: readonly [string, ...string[]],
  cwd: string,
  sessionId: string,
  signal: AbortSignal,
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
  let initialized = false
  const statuses = new Set<string>()
  await passiveExchange({
    command,
    cwd,
    signal,
    failed: refused,
    uniqueFields: true,
    initialize: { protocolVersion: 1, clientCapabilities: { _meta: { codexSessionReadScope: capability } } },
    frame(frame, { requested }) {
      if (!initialized) {
        if (frame.id !== 1 || "method" in frame || "params" in frame || !("result" in frame)) throw refused()
        const pin = decodePin(frame.result)
        if (Option.isNone(pin) || Option.isNone(decodeCapability(pin.value._meta.codexSessionReadScope, exact)))
          throw refused()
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
          statuses.has(method) ||
          auth[method](frame.params, exact)._tag === "None"
        )
          throw refused()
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
