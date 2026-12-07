import { expect, test } from "bun:test"
import type { Client } from "@agentclientprotocol/sdk"
import type { Peer } from "../src/session/acp/backend.js"
import { openExistingPeer, prepareOrdinaryPeer, promptExistingOnce } from "../src/session/acp/peer.js"

const binding = { backendID: "fixture", cwd: "/fixture-project", sessionId: "EXACT:Case/001 " }
const client: Client = {
  requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  sessionUpdate: () => {},
}
const prompt: Parameters<Peer["prompt"]>[0] = [{ type: "text", text: "Only the confirmed draft" }]
const signal = new AbortController().signal

function fixture(fail?: "missing" | "busy" | "model" | "mismatch" | "reply") {
  const calls: unknown[] = []
  const peer = (id: string): Peer => {
    let closed = false
    return {
      sessionId: id,
      close: async () => {
        if (closed) return
        closed = true
        calls.push("close")
      },
      closed: new Promise<void>(() => {}),
      cancel: async () => {},
      image: false,
      select: async (id) => {
        calls.push(["select", id])
        if (fail === "model") throw new Error("Invalid session while selecting model")
      },
      prompt: async (blocks) => {
        calls.push(["session/prompt", id, blocks])
        if (fail === "reply") throw new Error("Connection closed after dispatch")
        return { stopReason: "end_turn" }
      },
    }
  }
  return {
    calls,
    backend: {
      id: binding.backendID,
      connectExisting: async (cwd: string, _client: Client, _signal: AbortSignal, id: string) => {
        calls.push(["open exact", cwd, id])
        if (fail === "missing") throw new Error("Session not found")
        if (fail === "busy") throw new Error("Session is busy")
        return peer(fail === "mismatch" ? "wrong-id" : id)
      },
      connect: async (resume?: { sessionId: string }) => {
        calls.push(resume ? ["session/resume", resume.sessionId] : "session/new")
        if (resume && fail === "missing") throw new Error("Session not found")
        return peer(resume?.sessionId ?? "new")
      },
    },
  }
}

test("admits without prompting, then uses only the exact binding after reconnect", async () => {
  const first = fixture()
  const admitted = await openExistingPeer(first.backend, binding, client, "configured-model", signal)
  await admitted.close()
  expect(first.calls).toEqual([["open exact", binding.cwd, binding.sessionId], ["select", "configured-model"], "close"])

  const next = fixture()
  const reopened = await openExistingPeer(next.backend, binding, client, "configured-model", signal)
  try {
    expect(await promptExistingOnce(reopened, prompt)).toEqual({ stopReason: "end_turn" })
  } finally {
    await reopened.close()
  }
  expect(next.calls).toEqual([
    ["open exact", binding.cwd, binding.sessionId],
    ["select", "configured-model"],
    ["session/prompt", binding.sessionId, prompt],
    "close",
  ])
})

test("rejects unqualified adapters, blank IDs and changed adapters without connecting", async () => {
  const { backend, calls } = fixture()
  await expect(openExistingPeer({ id: backend.id }, binding, client, undefined, signal)).rejects.toThrow(
    "does not support",
  )
  await expect(openExistingPeer(backend, { ...binding, sessionId: " " }, client, undefined, signal)).rejects.toThrow(
    "Invalid",
  )
  await expect(
    openExistingPeer(backend, { ...binding, backendID: "other" }, client, undefined, signal),
  ).rejects.toThrow("Invalid")
  expect(calls).toEqual([])
})

for (const [failure, message, tail] of [
  ["missing", "not found", []],
  ["busy", "busy", []],
  ["mismatch", "different session ID", ["close"]],
  ["model", "Invalid session", [["select", "configured-model"], "close"]],
] as const) {
  test(`does not create or prompt when strict setup fails: ${failure}`, async () => {
    const { backend, calls } = fixture(failure)
    await expect(openExistingPeer(backend, binding, client, "configured-model", signal)).rejects.toThrow(message)
    expect(calls).toEqual([["open exact", binding.cwd, binding.sessionId], ...tail])
  })
}

test("reports an unknown outcome and does not resend or rebuild", async () => {
  const { backend, calls } = fixture("reply")
  const peer = await openExistingPeer(backend, binding, client, undefined, signal)
  try {
    await expect(promptExistingOnce(peer, prompt)).rejects.toThrow("It wasn’t resent")
  } finally {
    await peer.close()
  }
  expect(calls).toEqual([
    ["open exact", binding.cwd, binding.sessionId],
    ["session/prompt", binding.sessionId, prompt],
    "close",
  ])
})

test("an explicit retry after a busy refusal uses the same destination, without prompting", async () => {
  const busy = fixture("busy")
  await expect(openExistingPeer(busy.backend, binding, client, undefined, signal)).rejects.toThrow("busy")
  const released = fixture()
  const peer = await openExistingPeer(released.backend, binding, client, undefined, signal)
  await peer.close()
  expect(busy.calls).toEqual([["open exact", binding.cwd, binding.sessionId]])
  expect(released.calls).toEqual([["open exact", binding.cwd, binding.sessionId], "close"])
})

test("cancellation during strict model selection closes the peer and allows no prompt", async () => {
  const { backend, calls } = fixture()
  const abort = new AbortController()
  const selecting = Promise.withResolvers<void>()
  const opening = openExistingPeer(
    {
      ...backend,
      connectExisting: async (...args) => ({
        ...(await backend.connectExisting(...args)),
        select: async () => {
          selecting.resolve()
          return new Promise<void>(() => {})
        },
      }),
    },
    binding,
    client,
    "configured-model",
    abort.signal,
  )
  await selecting.promise
  abort.abort(new Error("Cancelled during setup"))
  await expect(opening).rejects.toThrow("Cancelled during setup")
  expect(calls).toEqual([["open exact", binding.cwd, binding.sessionId], "close"])
})

for (const failure of [undefined, "missing", "model"] as const) {
  test(`ordinary recovery retains its fallback policy: ${failure ?? "checkpoint valid"}`, async () => {
    const { backend, calls } = fixture(failure)
    const recovery = prepareOrdinaryPeer({
      saved: { value: { sessionId: binding.sessionId, legacy: false }, offset: 7 },
      open: async (resume) => ({ peer: await backend.connect(resume) }),
      remove: (owner) => owner.peer.close(),
      modelID: failure === "model" ? "configured-model" : undefined,
      signal,
    })
    const resume = ["session/resume", binding.sessionId]
    if (failure === "model") {
      const selection = ["select", "configured-model"]
      await expect(recovery).rejects.toThrow("Invalid session")
      expect(calls).toEqual([resume, selection, "close", resume, selection, "close", "session/new", selection])
      return
    }
    const { owner, offset } = await recovery
    expect(owner.peer.sessionId).toBe(failure ? "new" : binding.sessionId)
    expect(offset).toBe(failure ? 0 : 7)
    expect(calls).toEqual(failure ? [resume, "session/new"] : [resume])
  })
}
