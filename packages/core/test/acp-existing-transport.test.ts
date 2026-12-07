import { expect, test } from "bun:test"
import type { Client } from "@agentclientprotocol/sdk"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { connect } from "../src/session/acp/connection.js"
import { openExistingPeer, prepareOrdinaryPeer, promptExistingOnce } from "../src/session/acp/peer.js"

const agent = fileURLToPath(new URL("./fixture/acp-existing-agent.ts", import.meta.url))
const client: Client = {
  requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  sessionUpdate: () => {},
}
const sessionId = "External:Case/001 "
const prompt = [{ type: "text", text: "Confirmed draft only" }] as const

async function recording(mode: string) {
  const cwd = await mkdtemp(join(tmpdir(), "oc-acp-existing-"))
  const binding = { backendID: "fixture", cwd, sessionId }
  const backend = {
    id: binding.backendID,
    async connectExisting(cwd: string, client: Client, signal: AbortSignal, sessionId: string) {
      const peer = await connect([process.execPath, agent, mode, binding.sessionId], cwd, client, signal, {
        sessionId,
        exact: true,
      })
      return {
        ...peer,
        select: async (id: string) => {
          await peer.extension("session/set_model", { modelId: id })
        },
      }
    },
  }
  return {
    open: (modelID?: string) => openExistingPeer(backend, binding, client, modelID, AbortSignal.timeout(5_000)),
    ordinary: (signal: AbortSignal, resume?: { sessionId: string; legacy: boolean }) =>
      connect([process.execPath, agent, mode, binding.sessionId], cwd, client, signal, resume),
    cwd,
    async wire() {
      const log = await Bun.file(join(cwd, "requests.ndjson")).text()
      return log
        .trimEnd()
        .split("\n")
        .map((line): { method: string; params?: unknown } => JSON.parse(line))
    },
    [Symbol.asyncDispose]: () => rm(cwd, { recursive: true, force: true }),
  }
}

for (const mode of ["resume", "load"]) {
  test(`uses ${mode} for the exact ID on fresh agent connections`, async () => {
    await using fixture = await recording(mode)
    const admission = await fixture.open("configured-model")
    await admission.close()
    const turn = await fixture.open("configured-model")
    try {
      expect(await promptExistingOnce(turn, [...prompt])).toMatchObject({ stopReason: "end_turn" })
    } finally {
      await turn.close()
    }
    const wire = await fixture.wire()
    expect(wire.map((entry) => entry.method)).toEqual([
      "initialize",
      `session/${mode}`,
      "session/set_model",
      "initialize",
      `session/${mode}`,
      "session/set_model",
      "session/prompt",
    ])
    for (const index of [1, 4]) expect(wire[index]?.params).toEqual({ cwd: fixture.cwd, sessionId, mcpServers: [] })
    for (const index of [2, 5]) expect(wire[index]?.params).toEqual({ sessionId, modelId: "configured-model" })
    expect(wire[6]?.params).toEqual({ sessionId, prompt })
  })
}

for (const [mode, message, methods] of [
  ["unsupported", "does not support resume or load", []],
  ["missing", "Session not found", ["session/resume"]],
  ["busy", "Session is busy", ["session/resume"]],
  ["mismatch", "different session ID", ["session/resume"]],
  ["model", "Invalid session", ["session/resume", "session/set_model"]],
] as const) {
  test(`does not create or prompt after ${mode} on the wire`, async () => {
    await using fixture = await recording(mode)
    await expect(fixture.open("configured-model")).rejects.toThrow(message)
    expect((await fixture.wire()).map((entry) => entry.method)).toEqual(["initialize", ...methods])
  })
}

test("the agent exits after recording one prompt; there is no resend", async () => {
  await using fixture = await recording("lost")
  const peer = await fixture.open()
  try {
    await expect(promptExistingOnce(peer, [...prompt])).rejects.toThrow("It wasn’t resent")
  } finally {
    await peer.close()
  }
  const wire = await fixture.wire()
  expect(wire.map((entry) => entry.method)).toEqual(["initialize", "session/resume", "session/prompt"])
  expect(wire[2]?.params).toEqual({ sessionId, prompt })
})

test("ordinary recovery can still create a replacement when its saved session is missing", async () => {
  await using fixture = await recording("missing")
  const signal = AbortSignal.timeout(5_000)
  const { owner, offset } = await prepareOrdinaryPeer({
    saved: { value: { sessionId, legacy: false }, offset: 3 },
    open: async (resume) => ({ peer: await fixture.ordinary(signal, resume) }),
    remove: (owner) => owner.peer.close(),
    signal,
  })
  try {
    expect(offset).toBe(0)
    expect(owner.peer.sessionId).toBe("replacement")
  } finally {
    await owner.peer.close()
  }
  expect((await fixture.wire()).map((entry) => entry.method)).toEqual([
    "initialize",
    "session/resume",
    "initialize",
    "session/new",
  ])
})
