import { Option, Schema } from "effect"
import { Writable } from "node:stream"
import { launchAcpProcess } from "./connection.js"
import { RestoreRejection } from "./restore-rejection.js"

const MAX_FRAME_BYTES = 256 * 1024
const MAX_BYTES = 1024 * 1024
const MAX_FRAMES = 512

const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.optional(Schema.Int),
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.Unknown),
      result: Schema.optional(Schema.Unknown),
    }),
  ),
)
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
const object = (value: unknown): value is object => value !== null && typeof value === "object" && !Array.isArray(value)

const failed = () => new Error("ACP passive read could not verify the session")

// Qualification building block only. This proves exact-ID readability under
// a bounded v1 text-replay contract, NOT native directory membership or tool
// policy. There is no Peer, SDK callback, raw diagnostic, or history output.
export async function verifyPassiveCodexRead(
  command: readonly [string, ...string[]],
  cwd: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  if (!sessionId.trim() || !sessionId.isWellFormed() || Buffer.byteLength(sessionId) > 4096) throw failed()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const process = (() => {
    try {
      return launchAcpProcess(command, cwd, deadline)
    } catch {
      throw failed()
    }
  })()
  const { child, reaped } = process
  const timedOut = Promise.withResolvers<void>()
  const abort = () => timedOut.resolve()
  deadline.addEventListener("abort", abort, { once: true })
  try {
    const writer = Writable.toWeb(child.stdin).getWriter()
    const request = (id: number, method: "initialize" | "_session/read", params: object) =>
      writer.write(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`))
    await request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} })
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    const auth = new Set(["_auth/status_update", "auth/status_update"])
    let phase: "initialize" | "replay" | "finished" = "initialize"
    let bytes = 0
    let frames = 0
    const pending = Buffer.alloc(MAX_FRAME_BYTES)
    let length = 0
    let replayStarted = false
    let user = false
    let agent = false
    for await (const chunk of child.stdout) {
      bytes += chunk.length
      if (bytes > MAX_BYTES) throw failed()
      let start = 0
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const part = chunk.subarray(start, end < 0 ? chunk.length : end)
        if (phase === "finished" || length + part.length > MAX_FRAME_BYTES) throw failed()
        part.copy(pending, length)
        length += part.length
        if (end < 0) break
        if (++frames > MAX_FRAMES) throw failed()
        const decoded = decodeFrame(decoder.decode(pending.subarray(0, length)), { onExcessProperty: "error" })
        pending.fill(0, 0, length)
        length = 0
        start = end + 1
        if (Option.isNone(decoded)) throw failed()
        const frame = decoded.value
        if ("error" in frame) throw failed()
        if (phase === "initialize") {
          if (
            frame.id !== 1 ||
            "method" in frame ||
            "params" in frame ||
            !("result" in frame) ||
            start !== chunk.length
          )
            throw failed()
          if (Option.isNone(decodePin(frame.result)))
            throw new RestoreRejection("unsupported", "The adapter does not qualify for passive ACP reading")
          phase = "replay"
          // cwd only sets the subprocess directory; the pinned read does not
          // check that a supplied cwd owns this native session.
          await request(2, "_session/read", { sessionId })
          continue
        }
        if ("method" in frame) {
          if ("id" in frame || "result" in frame || !("params" in frame)) throw failed()
          if (!replayStarted && object(frame.params) && frame.method && auth.delete(frame.method)) continue
          if (frame.method !== "session/update") throw failed()
          const replay = decodeReplay(frame.params)
          if (Option.isNone(replay) || replay.value.sessionId !== sessionId) throw failed()
          replayStarted = true
          const update = replay.value.update
          if (update.sessionUpdate === "session_info_update") continue
          if (!update.content.text.isWellFormed()) throw failed()
          if (update.content.text.trim()) {
            if (update.sessionUpdate === "user_message_chunk") user = true
            else agent = true
          }
          continue
        }
        // The pinned v1 operation returns {} only after replay. An empty or
        // one-sided text replay, non-empty result, or missing terminator fails.
        if (
          frame.id !== 2 ||
          "params" in frame ||
          !user ||
          !agent ||
          !object(frame.result) ||
          Object.keys(frame.result).length !== 0
        )
          throw failed()
        phase = "finished"
        await writer.close()
      }
    }
    await Promise.race([reaped, timedOut.promise])
    if (phase !== "finished" || length || deadline.aborted || child.exitCode !== 0) throw failed()
  } catch (cause) {
    if (cause instanceof RestoreRejection) throw cause
    // Never attach wire errors as a cause; parsers can include raw content.
    throw failed()
  } finally {
    deadline.removeEventListener("abort", abort)
    process.detach()
    await process.close().catch(() => {
      throw failed()
    })
  }
}
