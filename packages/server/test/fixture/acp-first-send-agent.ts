import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { appendFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

const record = (item: object) => appendFileSync("first-send-wire.ndjson", `${JSON.stringify(item)}\n`)
const send = (item: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...item }))
const settings = Bun.file("first-send-mode.json")
const mode: { setup?: string; turn?: string; wrapper?: string } = (await settings.exists()) ? await settings.json() : {}
let pending: number | undefined
let resumed: string | undefined
const update = (sessionId: string | undefined, text: string, sessionUpdate = "agent_message_chunk") =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } })
const option = {
  id: "mode",
  name: "Fixture mode",
  category: "mode",
  type: "select",
  currentValue: "fixture-limited",
  options: [
    { value: "fixture-limited", name: "Fixture limited" },
    { value: "fixture-wide", name: "Fixture wide" },
  ],
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  record(frame)
  const reply = (result: object) => send({ id: frame.id, result })
  switch (frame.method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentCapabilities:
          mode.setup === "unsupported"
            ? {}
            : mode.setup === "load-only"
              ? { loadSession: true }
              : { sessionCapabilities: { resume: {} } },
      })
      break
    case "session/resume":
      if (mode.setup === "busy") send({ id: frame.id, error: { code: -32077, message: "Fixture writer is open" } })
      else if (mode.setup === "error")
        send({ id: frame.id, error: { code: -32603, message: "Fixture internal error" } })
      else if (mode.setup === "wrong-id") reply({ sessionId: "fixture:other" })
      else {
        resumed = frame.params.sessionId
        if (mode.turn?.startsWith("reply")) update(resumed, "setup-content-must-not-escape")
        if (mode.setup === "revision-during-resume") writeFileSync("fixture-policy", "changed during resume")
        if (mode.setup === "config-update")
          send({
            method: "session/update",
            params: {
              sessionId: resumed,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [{ ...option, currentValue: "fixture-wide" }],
              },
            },
          })
        reply(
          mode.setup === "missing-mode"
            ? {}
            : {
                configOptions:
                  mode.setup === "duplicate-mode"
                    ? [option, { ...option, id: "mode2" }]
                    : mode.setup === "unlisted-mode"
                      ? [{ ...option, options: [] }]
                      : mode.setup === "wrong-mode"
                        ? [{ ...option, currentValue: "fixture-wide" }]
                        : [option],
                ...(mode.setup === "contradictory-mode" && {
                  modes: { currentModeId: "fixture-wide", availableModes: [] },
                }),
              },
        )
        if (mode.setup === "mode-update")
          send({
            method: "session/update",
            params: {
              sessionId: resumed,
              update: { sessionUpdate: "current_mode_update", currentModeId: "fixture-wide" },
            },
          })
      }
      break
    case "session/prompt": {
      if (resumed === undefined || frame.params.sessionId !== resumed || !mode.wrapper)
        throw new Error("Unexpected fixture prompt")
      using db = new Database("first-send.sqlite", { readonly: true })
      const target = db
        .query<{ external_target: string | null }, [string]>("SELECT external_target FROM session_v2 WHERE id = ?")
        .get(mode.wrapper)?.external_target
      if (!target) throw new Error("Missing fixture binding")
      const row = db
        .query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?")
        .get(`acp-first-send-target/v1/${createHash("sha256").update(target).digest("hex")}`)
      const journal = row && JSON.parse(row.value)
      const journalAtPrompt = journal?.wrapperID === mode.wrapper ? journal.kind : undefined
      record({ journalAtPrompt })
      if (journalAtPrompt !== "attempted" && journalAtPrompt !== "turn-attempted")
        throw new Error("No committed attempt at the wire boundary")
      if (mode.turn === "lost") process.exit(0)
      if (mode.turn === "invalid") {
        reply({ stopReason: "fixture-invalid" })
        break
      }
      if (mode.turn?.startsWith("reply")) {
        update("fixture:other", "foreign-content-must-not-escape")
        update(resumed, "thought-content-must-not-escape", "agent_thought_chunk")
        update(resumed, "\x1b[3")
        update(resumed, "1mreply:\t\u202e赤\r\n\u009dtitle")
        update(resumed, "-content\x1b\\\x00")
        if (mode.turn === "reply-large") {
          update(resumed, "a".repeat(32 * 1024 - Buffer.byteLength("reply:\t赤\n") - 3))
          update(resumed, "😀not-included")
        }
      }
      pending = frame.id
      send({
        id: 801,
        method: "session/request_permission",
        params: {
          sessionId: resumed,
          toolCall: { toolCallId: "fixture-tool", title: "Must not run", status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      })
      break
    }
    case undefined:
      if (frame.id !== 801 || pending === undefined || frame.result?.outcome?.outcome !== "cancelled")
        throw new Error("Permission was not cancelled")
      send({ id: pending, result: { stopReason: "end_turn" } })
      pending = undefined
      break
    default:
      send({ id: frame.id, error: { code: -32601, message: "Unexpected fixture method" } })
  }
}
