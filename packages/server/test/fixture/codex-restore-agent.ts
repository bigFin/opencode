import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const mode = (await Bun.file("codex-mode").text()).trim()
const activeWriter = (threadId: string) => ({ reason: "thread_active_writer", threadId })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync("codex-wire.ndjson", `${JSON.stringify({ method, params })}\n`)
  const reply = (value: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...value }))
  if (method === "initialize") {
    if (mode === "initialize-error") {
      reply({ error: { code: -32600, message: "fixture", data: activeWriter("Opaque:Case/001 ") } })
    } else {
      reply({
        result: {
          protocolVersion: 1,
          agentInfo: {
            name: "@agentclientprotocol/codex-acp",
            version: mode === "wrong-version" ? "2.12.0" : "2.13.0",
          },
          agentCapabilities: { loadSession: true, sessionCapabilities: mode === "load-only" ? {} : { resume: {} } },
        },
      })
    }
  } else if (method === "session/resume") {
    if (mode === "ok") reply({ result: {} })
    else
      reply({
        error: {
          code: mode === "wrong-code" ? -32603 : -32600,
          message: "busy or missing is not a classification",
          data:
            mode === "message-only"
              ? undefined
              : activeWriter(mode === "wrong-id" ? params.sessionId.trim() : params.sessionId),
        },
      })
  } else {
    throw new Error(`Unexpected Codex fixture method: ${method}`)
  }
}
