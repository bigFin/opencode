import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const exact = "Fixture:Exact/001 "
const send = (body: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }))

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  appendFileSync("restore-wire.ndjson", `${line}\n`)
  const reply = (result: object) => send({ id: request.id, result })
  const error = (code: number, message: string) => send({ id: request.id, error: { code, message } })
  if (request.method === "initialize") {
    const unsupported = await Bun.file(".restore-no-capability").exists()
    reply({ protocolVersion: 1, agentCapabilities: unsupported ? {} : { sessionCapabilities: { resume: {} } } })
    continue
  }
  if (request.method !== "session/resume") {
    error(-32601, "Fixture supports exact resume only")
    continue
  }
  switch (request.params.sessionId) {
    case exact:
      reply({})
      break
    case "busy":
      if (await Bun.file(".restore-writer-closed").exists()) reply({})
      else error(-32041, "Fixture writer lock")
      break
    case "refused":
      error(-32042, "Fixture refused restore")
      break
    case "unknown":
      error(-32603, "busy or missing; private fixture details")
      break
    default:
      error(-32043, "Fixture ID not found")
  }
}
