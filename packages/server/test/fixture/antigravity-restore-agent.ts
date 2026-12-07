import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const mode = (await Bun.file("agy-mode").text()).trim()
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync("agy-wire.ndjson", `${JSON.stringify({ method, params })}\n`)
  const send = (value: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...value }))
  if (method === "initialize") {
    send({
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: mode === "wrong-version" ? "1.5.24" : "1.5.25" },
        agentCapabilities: { loadSession: true, sessionCapabilities: mode === "load-only" ? {} : { resume: {} } },
      },
    })
  } else if (method === "session/resume") {
    if (mode === "generic-error") {
      send({ error: { code: -32603, message: "Fixture: busy or missing, not a classification" } })
    } else {
      send({
        result: {
          sessionId:
            mode === "no-echo"
              ? undefined
              : mode === "wrong-id"
                ? "00000000-0000-4000-8000-000000000009"
                : params.sessionId,
          models: { currentModelId: "fixture-model", availableModels: [{ modelId: "fixture-model", name: "Fixture" }] },
        },
      })
    }
  } else {
    send({ error: { code: -32601, message: "Unexpected fixture method" } })
  }
}
