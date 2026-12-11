import { Option, Schema } from "effect"
import { visit } from "jsonc-parser"
import { Writable } from "node:stream"
import { launchAcpProcess } from "./connection.js"
import { RestoreRejection } from "./restore-rejection.js"

const MAX_FRAME_BYTES = 256 * 1024
const MAX_BYTES = 1024 * 1024
const MAX_FRAMES = 512

const Frame = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optional(Schema.Int),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Frame))
export type PassiveFrame = typeof Frame.Type
type Request = { method: "_session/read" | "_session/verifyReadScope"; params: object }

export const object = (value: unknown): value is object =>
  value !== null && typeof value === "object" && !Array.isArray(value)

function uniqueFields(text: string) {
  const objects: Set<string>[] = []
  let valid = true
  visit(
    text,
    {
      onObjectBegin: () => {
        objects.push(new Set())
      },
      onObjectEnd: () => {
        objects.pop()
      },
      onObjectProperty: (name) => {
        const fields = objects.at(-1)
        if (!fields || fields.has(name)) valid = false
        fields?.add(name)
      },
      onError: () => {
        valid = false
      },
    },
    { disallowComments: true },
  )
  return valid
}

// Only initialize and one passive operation can be written. There is no SDK
// peer, callback, tracing, or forwarding of stream/RPC diagnostics.
export async function passiveExchange(input: {
  command: readonly [string, ...string[]]
  cwd: string
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  failed: () => Error
  uniqueFields?: true
  initialize: object
  frame: (frame: PassiveFrame, state: { buffered: boolean; requested: boolean }) => Request | "complete" | undefined
}): Promise<void> {
  const { failed } = input
  const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)])
  const process = (() => {
    try {
      return launchAcpProcess(input.command, input.cwd, deadline, input.env)
    } catch {
      throw failed()
    }
  })()
  const { child, reaped } = process
  const timedOut = Promise.withResolvers<void>()
  const abort = () => timedOut.resolve()
  deadline.addEventListener("abort", abort, { once: true })
  const pending = Buffer.alloc(MAX_FRAME_BYTES)
  try {
    const writer = Writable.toWeb(child.stdin).getWriter()
    const write = (id: number, method: "initialize" | Request["method"], params: object) =>
      writer.write(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`))
    await write(1, "initialize", input.initialize)
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    let bytes = 0
    let frames = 0
    let length = 0
    let request: Request | undefined
    let requested = false
    let complete = false
    for await (const chunk of child.stdout) {
      bytes += chunk.length
      if (bytes > MAX_BYTES) throw failed()
      let start = 0
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const part = chunk.subarray(start, end < 0 ? chunk.length : end)
        if (complete || length + part.length > MAX_FRAME_BYTES) throw failed()
        part.copy(pending, length)
        length += part.length
        if (end < 0) break
        if (++frames > MAX_FRAMES) throw failed()
        const text = decoder.decode(pending.subarray(0, length))
        if (input.uniqueFields && !uniqueFields(text)) throw failed()
        const frame = decode(text, { onExcessProperty: "error" })
        pending.fill(0, 0, length)
        length = 0
        start = end + 1
        if (Option.isNone(frame) || "error" in frame.value) throw failed()
        const action = input.frame(frame.value, { buffered: start !== chunk.length, requested })
        if (action === "complete") {
          if (!requested) throw failed()
          complete = true
          await writer.close()
        } else if (action) {
          if (request || requested) throw failed()
          request = action
        }
      }
      // Do not let already buffered peer data satisfy a request not yet sent.
      if (request && !length) {
        await write(2, request.method, request.params)
        requested = true
        request = undefined
      }
    }
    await Promise.race([reaped, timedOut.promise])
    if (!complete || length || deadline.aborted || child.exitCode !== 0) throw failed()
  } catch (cause) {
    if (cause instanceof RestoreRejection) throw cause
    throw failed()
  } finally {
    pending.fill(0)
    deadline.removeEventListener("abort", abort)
    process.detach()
    await process.close().catch(() => {
      throw failed()
    })
  }
}
