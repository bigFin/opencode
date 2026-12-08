import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const mode = await Bun.file("passive-mode").text()
const record = (frame: object) =>
  appendFileSync("passive-wire.ndjson", JSON.stringify({ ...frame, pid: process.pid }) + "\n")
const send = (frame: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n")
const secret = "synthetic-replay-content-must-not-escape"
const update = (sessionId: string, sessionUpdate: string, text = secret) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } })

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  record({ method, params })
  const reply = (result: object) => send({ id, result })
  if (method === "initialize") {
    if (mode === "early") update("Opaque:Case/Passive ", "user_message_chunk")
    reply({
      protocolVersion: mode === "wrong-protocol" ? 2 : 1,
      agentInfo: { name: "@agentclientprotocol/codex-acp", version: mode === "wrong-version" ? "2.12.0" : "2.13.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      _meta: { sessionRead: { supported: mode !== "no-read" } },
    })
    continue
  }
  if (method === "session/resume" && mode === "held") {
    send({
      id,
      error: { code: -32600, message: secret, data: { reason: "thread_active_writer", threadId: params.sessionId } },
    })
    continue
  }
  if (method !== "_session/read") throw new Error("Unexpected fixture wire method")
  const sessionId = params.sessionId
  if (mode === "timeout") {
    await Bun.sleep(60_000)
    break
  }
  if (mode === "read-error") {
    send({
      id,
      error: { code: -32600, message: secret, data: { reason: "thread_active_writer", threadId: sessionId } },
    })
    continue
  }
  if (mode === "malformed") {
    process.stdout.write(`{not-json:${secret}}\n`)
    continue
  }
  if (mode === "utf8") {
    process.stdout.write(Buffer.from([0xff, 10]))
    continue
  }
  if (mode === "oversize") {
    update(sessionId, "user_message_chunk", "x".repeat(256 * 1024))
    continue
  }
  if (mode === "too-many") {
    for (let index = 0; index < 512; index++) update(sessionId, "user_message_chunk")
    continue
  }
  if (mode === "too-large") {
    for (let index = 0; index < 8; index++) update(sessionId, "user_message_chunk", "x".repeat(160 * 1024))
    continue
  }
  if (mode === "callback") {
    send({ id: 700, method: "session/request_permission", params: { content: secret } })
    continue
  }
  if (mode === "empty") {
    reply({})
    continue
  }
  if (mode === "metadata-only") {
    send({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "session_info_update", title: secret } },
    })
    reply({})
    continue
  }
  if (mode === "bad-content") {
    update(sessionId, "user_message_chunk", "\ud800")
    continue
  }
  if (mode === "held") {
    send({ method: "_auth/status_update", params: { authStatus: "fixture" } })
    send({ method: "auth/status_update", params: { state: "fixture" } })
  }
  update(mode === "wrong-id" ? sessionId.trim() : sessionId, "user_message_chunk")
  if (mode === "partial") {
    reply({})
    continue
  }
  update(sessionId, "agent_message_chunk")
  if (mode === "eof") break
  if (mode === "truncated") {
    process.stdout.write(`{"jsonrpc":"2.0","id":${id},"result":{}}`)
    break
  }
  reply(mode === "bad-result" ? { unexpected: secret } : {})
  if (mode === "late") update(sessionId, "agent_message_chunk")
  if (mode === "bad-exit") process.exitCode = 3
}
