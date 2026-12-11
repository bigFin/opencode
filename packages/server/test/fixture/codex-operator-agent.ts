import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [, , role, shellCanary, ...args] = process.argv
const record = (entry: object) => appendFileSync("codex-operator-wire.ndjson", `${JSON.stringify(entry)}\n`)
const send = (frame: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }))
record({ role, shellCanary, canary: process.env.OPENCODE_CODEX_TEST_CANARY ?? null, args })

const agentInfo = { name: "@agentclientprotocol/codex-acp", version: "2.13.0" }
const interactive = args.includes("--interactive-approvals-v2")
const ask = (id: number, sessionId: string, rawInput?: object) =>
  send({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: `fixture-${id}`, title: "Fixture", status: "pending", rawInput },
      options: [
        { optionId: "fixture-allow", name: "Allow", kind: "allow_once" },
        ...(interactive ? [{ optionId: "fixture-deny", name: "Deny", kind: "reject_once" }] : []),
      ],
    },
  })
const command = {
  kind: "command",
  command: "  printf 'synthetic command'  ",
  cwd: process.cwd(),
  reason: "Synthetic reason",
  rejectEffect: "decline",
}
let pending: number | undefined
let cancelOnDeny = false
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  record({ role, method, params, result })
  const reply = (result: object) => send({ id, result })
  if (method === "initialize") {
    reply({
      protocolVersion: 1,
      agentInfo,
      ...(role === "restore"
        ? { _meta: { codexSessionReadScope: params.clientCapabilities?._meta?.codexSessionReadScope } }
        : { agentCapabilities: { sessionCapabilities: role === "writer" ? { resume: {} } : { list: {} } } }),
    })
  } else if (role === "listing" && method === "session/list") {
    reply({ sessions: [{ sessionId: "owned:listed", cwd: process.cwd() }] })
  } else if (role === "restore" && method === "_session/verifyReadScope") {
    reply({ verified: params.cwd === process.cwd() && params.sessionId.startsWith("owned:") })
  } else if (role === "writer" && method === "session/resume") {
    const mode = await Bun.file("codex-operator-mode").text()
    if (mode === "busy") {
      send({
        id,
        error: {
          code: -32600,
          message: "Fixture",
          data: { reason: "thread_active_writer", threadId: params.sessionId },
        },
      })
    } else {
      if (interactive) ask(40, params.sessionId, command)
      reply({
        sessionId: params.sessionId,
        configOptions: [
          { id: "mode", category: "mode", type: "select", currentValue: mode, options: [{ value: mode }] },
        ],
      })
    }
  } else if (role === "writer" && method === "session/prompt") {
    if (params.sessionId === "owned:lost") process.exit(0)
    pending = id
    cancelOnDeny = params.sessionId === "owned:cancel"
    const unqualified = params.sessionId === "owned:missing-effect"
    ask(
      42,
      params.sessionId,
      interactive
        ? { ...command, rejectEffect: unqualified ? undefined : cancelOnDeny ? "cancel" : "decline" }
        : undefined,
    )
    if (interactive && !unqualified)
      ask(43, params.sessionId, { ...command, command: "Must never replace the first request" })
  } else if (role === "writer" && (id === 40 || id === 43) && result?.outcome?.outcome === "cancelled") {
    // The setup and concurrent callbacks must never reach the broker UI.
  } else if (
    role === "writer" &&
    id === 42 &&
    pending !== undefined &&
    (interactive || result?.outcome?.outcome === "cancelled")
  ) {
    const stopReason = cancelOnDeny && result?.outcome?.optionId === "fixture-deny" ? "cancelled" : "end_turn"
    send({ id: pending, result: { stopReason } })
    pending = undefined
  } else {
    throw new Error(`Unexpected ${role} fixture method: ${method}`)
  }
}
