import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const cwd = process.cwd()
const mode = (await Bun.file("list-mode").exists()) ? await Bun.file("list-mode").text() : ""
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync("list-wire.ndjson", line + "\n")
  const reply = (result: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentInfo: { name: mode === "wrong-peer" ? "other" : "qualified-fixture", version: "1" },
        agentCapabilities: { sessionCapabilities: mode === "no-list" ? {} : { list: {} } },
      })
      break
    case "session/list": {
      if (params.cwd !== cwd) throw new Error("Unexpected list directory")
      const one = { cwd, sessionId: "Opaque:Case/001 ", title: "Same title", _meta: { private: "discard" } }
      const two = { cwd, sessionId: "opaque:Case/001 ", title: "Same title" }
      switch (params.cursor) {
        case "opaque Page/002 ":
          reply({ sessions: [two], nextCursor: null })
          break
        case "duplicate":
          reply({ sessions: [one, one] })
          break
        case "wrong-directory":
          reply({ sessions: [one, { ...two, cwd: `${cwd}/other` }] })
          break
        case "malformed":
          reply({ sessions: [{ cwd, title: "no ID" }] })
          break
        case "bad-title":
          reply({ sessions: [{ ...one, title: "\x1b[33m" }] })
          break
        case "many":
          reply({ sessions: Array.from({ length: 51 }, (_, index) => ({ ...one, sessionId: `${index}` })) })
          break
        case "large":
          reply({ sessions: [one], _meta: { large: "x".repeat(300 * 1024) } })
          break
        case "stuck":
          reply({ sessions: [], nextCursor: params.cursor })
          break
        case "callback":
          console.log(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 700,
              method: "fs/write_text_file",
              params: {
                path: `${cwd}/forbidden-write`,
                content: "must not write",
              },
            }),
          )
          reply({ sessions: [one] })
          break
        default:
          if (params.cursor !== undefined) throw new Error("Unexpected opaque cursor")
          reply({ sessions: [one], nextCursor: "opaque Page/002 " })
      }
      break
    }
    default:
      throw new Error(`Unexpected external-list method: ${method}`)
  }
}
