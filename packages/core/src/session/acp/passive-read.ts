import { Option, Schema } from "effect"
import { object, passiveExchange } from "./passive-transport.js"
import { RestoreRejection } from "./restore-rejection.js"

const decodePin = Schema.decodeUnknownOption(
  Schema.Struct({
    protocolVersion: Schema.Literal(1),
    agentInfo: Schema.Struct({
      name: Schema.Literal("@agentclientprotocol/codex-acp"),
      version: Schema.Literal("2.13.0"),
    }),
    _meta: Schema.Struct({ sessionRead: Schema.Struct({ supported: Schema.Literal(true) }) }),
  }),
)
const decodeReplay = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: Schema.String,
    update: Schema.Union([
      Schema.Struct({
        sessionUpdate: Schema.Literals(["user_message_chunk", "agent_message_chunk"]),
        content: Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      }),
      Schema.Struct({ sessionUpdate: Schema.Literal("session_info_update") }),
    ]),
  }),
)
const failed = () => new Error("ACP passive read could not verify the session")

// This proves exact-ID readability, not native membership. It is separate
// from the metadata-only scope check and is never its fallback.
export async function verifyPassiveCodexRead(
  command: readonly [string, ...string[]],
  cwd: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  if (!sessionId.trim() || !sessionId.isWellFormed() || Buffer.byteLength(sessionId) > 4096) throw failed()
  const auth = new Set(["_auth/status_update", "auth/status_update"])
  let initialized = false
  let replayStarted = false
  let user = false
  let agent = false
  await passiveExchange({
    command,
    cwd,
    signal,
    failed,
    initialize: { protocolVersion: 1, clientCapabilities: {} },
    frame(frame, { buffered }) {
      if (!initialized) {
        if (frame.id !== 1 || "method" in frame || "params" in frame || !("result" in frame) || buffered) throw failed()
        if (Option.isNone(decodePin(frame.result)))
          throw new RestoreRejection("unsupported", "The adapter does not qualify for passive ACP reading")
        initialized = true
        return { method: "_session/read", params: { sessionId } }
      }
      if ("method" in frame) {
        if ("id" in frame || "result" in frame || !("params" in frame)) throw failed()
        if (!replayStarted && object(frame.params) && frame.method && auth.delete(frame.method)) return
        if (frame.method !== "session/update") throw failed()
        const replay = decodeReplay(frame.params)
        if (Option.isNone(replay) || replay.value.sessionId !== sessionId) throw failed()
        replayStarted = true
        const update = replay.value.update
        if (update.sessionUpdate === "session_info_update") return
        if (!update.content.text.isWellFormed()) throw failed()
        if (update.content.text.trim()) {
          if (update.sessionUpdate === "user_message_chunk") user = true
          else agent = true
        }
        return
      }
      if (
        frame.id !== 2 ||
        "params" in frame ||
        !user ||
        !agent ||
        !object(frame.result) ||
        Object.keys(frame.result).length !== 0
      )
        throw failed()
      return "complete"
    },
  })
}
