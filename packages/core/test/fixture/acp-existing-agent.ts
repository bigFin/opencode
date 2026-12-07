import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [mode, exactID] = process.argv.slice(2)
const send = (body: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }))
let opened: string | undefined

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  appendFileSync("requests.ndjson", `${line}\n`)
  const reply = (result: object) => send({ id: request.id, result })
  const fail = (message: string) => send({ id: request.id, error: { code: -32602, message } })
  switch (request.method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentCapabilities:
          mode === "unsupported"
            ? {}
            : { loadSession: true, ...(mode !== "load" && { sessionCapabilities: { resume: {} } }) },
      })
      break
    case "session/load":
    case "session/resume":
      if (request.params.sessionId !== exactID || mode === "missing") {
        fail("Session not found")
        break
      }
      if (mode === "busy") {
        fail("Session is busy")
        break
      }
      opened = request.params.sessionId
      reply(mode === "mismatch" ? { sessionId: "wrong-id" } : {})
      break
    case "session/new":
      opened = "replacement"
      reply({ sessionId: opened })
      break
    case "session/set_model":
      if (mode === "model") fail("Invalid session while selecting model")
      else reply({})
      break
    case "session/prompt":
      if (!opened || request.params.sessionId !== opened) {
        fail("Session not open")
        break
      }
      if (mode === "lost") process.exit(1)
      reply({ stopReason: "end_turn" })
      break
    default:
      fail("Unexpected request")
  }
}
