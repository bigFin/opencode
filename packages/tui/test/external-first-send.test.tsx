import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { loadExternalFirstSend } from "../src/component/external-first-send-source"
import type {
  ExternalFirstSendCapability,
  FirstSendDestination,
  LiveApproval,
} from "../src/component/external-first-send"
import { createAppFixture } from "./fixture/app"
import { directory, json, type FetchHandler } from "./fixture/tui-client"

const endpoint = "/api/experimental/external-session"
const sessionID = "ses_confirm_fixture"
const externalSessionID = " Exact/Fixture:007 "
const projectID = "proj_test"
const policy = {
  id: "fixture.read-only",
  revision: "b".repeat(64),
  disclosure:
    "The fixture harness runs tools under its own policy. Some tools run without asking here. OpenCode cancels approval requests.",
}
const identity = { id: policy.id, revision: policy.revision }
const scope = { directory, projectID, workspaceID: null }
const info = {
  id: sessionID,
  title: "Staged wrapper",
  projectID,
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  experimental: { readOnly: true },
}
type Review = Parameters<ExternalFirstSendCapability["confirm"]>[0]
type Draft = Parameters<ExternalFirstSendCapability["review"]>[0]
type Setup = Awaited<ReturnType<typeof createAppFixture>>

async function fixture(
  capability?: ExternalFirstSendCapability,
  direct = false,
  wrapperProject = projectID,
  http?: FetchHandler,
  width = 115,
) {
  const writes: string[] = []
  const destinations: FirstSendDestination[] = []
  const app = await createAppFixture({
    width,
    height: 38,
    reconnectDelay: 50,
    args: direct ? { sessionID } : undefined,
    config: {
      tabs: { mode: "off" },
      animations: false,
      experimental: { external_session_restore: true },
      keybinds: { "prompt.submit": "f4", "session.queued_prompts": "f3", "terminal.toggle": "f6" },
    },
    externalFirstSend: capability
      ? (destination) => {
          destinations.push(destination)
          return capability
        }
      : undefined,
    fetch: async (url, request) => {
      if (request.method !== "GET" && url.pathname !== `${endpoint}/open` && !url.pathname.endsWith("/view"))
        writes.push(url.pathname)
      const response = await http?.(url, request)
      if (response) return response
      if (url.pathname === endpoint)
        return json({
          location: scope,
          data: { adapters: [{ id: "fixture", name: "Fixture CLI", exactID: true, listing: false }] },
        })
      if (url.pathname === `${endpoint}/open`)
        return json({
          location: scope,
          data: { sessionID, adapterID: "fixture", externalSessionID, readOnly: true, history: "unavailable" },
        })
      if (url.pathname === `/api/session/${sessionID}`) return json({ data: { ...info, projectID: wrapperProject } })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname.startsWith(`/api/session/${sessionID}/`)) return json({ data: [] })
    },
  })
  return { ...app, destinations, writes }
}

const visible = (app: Setup, text: string) => app.waitForFrame((frame) => frame.includes(text))
const focused = (app: Setup) => app.waitFor(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable)
const editor = (app: Setup) => app.renderer.currentFocusedRenderable as TextareaRenderable

async function adopt(app: Setup) {
  await visible(app, "commands")
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText("Switch session")
  await visible(app, "Switch session")
  app.mockInput.pressEnter()
  await visible(app, "External harnesses")
  app.mockInput.pressKey("t", { ctrl: true })
  await visible(app, "Choose a harness")
  app.mockInput.pressEnter()
  await visible(app, "does not list")
  app.mockInput.pressKey("e", { ctrl: true })
  await app.waitForFrame(
    (frame) => frame.includes("Review exact ID") && app.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await app.mockInput.typeText(externalSessionID)
  app.mockInput.pressEnter()
  await visible(app, "Open existing session")
  app.mockInput.pressEnter()
  await visible(app, "Read-only external session")
}

function ready(draft: Draft, extra: Partial<Review> = {}) {
  return {
    status: "ready" as const,
    review: { ...draft, reviewID: crypto.randomUUID(), expiresAt: Date.now() + 120_000, policy, ...extra },
  }
}

async function review(app: Setup) {
  app.mockInput.pressKey("e", { ctrl: true })
  return visible(app, "Review first external message")
}

function send(app: Setup) {
  app.mockInput.pressArrow("right")
  app.mockInput.pressEnter()
  app.mockInput.pressEnter()
}

test("review freezes the exact multiline text and scoped destination; Cancel and Escape preserve the draft", async () => {
  const drafts: Draft[] = []
  const sends: Review[] = []
  const dispatch = Promise.withResolvers<Awaited<ReturnType<ExternalFirstSendCapability["confirm"]>>>()
  await using app = await fixture({
    policy,
    receipt: async () => ({ status: "not-started" }),
    review: async (draft) => {
      drafts.push(draft)
      return ready(draft)
    },
    confirm: async (value) => {
      sends.push(value)
      return dispatch.promise
    },
  })
  try {
    await adopt(app)
    await focused(app)
    const text = " leading  \n\nsecond line "
    await app.mockInput.typeText(" leading  ")
    app.mockInput.pressEnter()
    app.mockInput.pressEnter()
    await app.mockInput.typeText("second line ")
    app.mockInput.pressKey("F4")
    expect(editor(app).plainText).toBe(text)
    expect(sends).toHaveLength(0)
    const frame = await review(app)
    const target = app.destinations[0]!
    expect(target).toEqual({
      server: expect.stringMatching(/^http:\/\//),
      projectID,
      directory,
      adapterID: "fixture",
      externalSessionID,
      sessionID,
    })
    for (const label of [
      target.server,
      directory,
      `(${JSON.stringify(projectID)})`,
      'Adapter: "fixture"',
      `External ID: ${JSON.stringify(externalSessionID)}`,
      '" leading  "',
      '""',
      '"second line "',
      "Cancel",
      "Send once",
      "Harness policy:",
    ])
      expect(frame).toContain(label)
    expect(frame.replace(/\s/g, "")).toContain(policy.disclosure.replace(/\s/g, ""))
    expect(drafts).toEqual([{ ...target, text }])
    app.mockInput.pressEnter() // default is Cancel
    await focused(app)
    expect(editor(app).plainText).toBe(text)
    expect(sends).toHaveLength(0)
    await review(app)
    app.mockInput.pressEscape()
    await focused(app)
    expect(editor(app).plainText).toBe(text)
    expect(sends).toHaveLength(0)
    await review(app)
    send(app)
    await visible(app, "Waiting for the harness")
    expect(sends).toEqual([expect.objectContaining({ ...target, text })])
    expect(Object.isFrozen(sends[0])).toBe(true)
    expect(Object.isFrozen(sends[0]?.policy)).toBe(true)
    dispatch.resolve({ status: "acknowledged", stopReason: "end_turn" })
    const receipt = await visible(app, "does not certify task success")
    expect(receipt).toContain("end_turn")
    expect(receipt).toContain("Earlier messages")
    expect(receipt).not.toContain("Stop")
    expect(receipt).not.toContain("Review draft")
    expect(app.writes).toEqual([])
  } finally {
    dispatch.resolve({ status: "unknown" })
  }
})

test("a definite busy result requires a fresh review; a lost confirm reply cannot unlock or retry", async () => {
  const called: Review[] = []
  let reads = 0
  await using app = await fixture({
    policy,
    receipt: async () => {
      reads++
      if (reads === 5) throw new Error("fixture status unavailable")
      return { status: "not-started" }
    },
    review: async (draft) => ready(draft),
    confirm: async (value) => {
      called.push(value)
      if (called.length === 1) return { status: "not-attempted", reason: "busy" }
      throw new Error("lost fixture reply")
    },
  })
  await adopt(app)
  await focused(app)
  await app.mockInput.typeText("fixture draft")
  await review(app)
  send(app)
  await visible(app, "Close the session in its original harness")
  app.mockInput.pressKey("r", { ctrl: true })
  await focused(app)
  expect(editor(app).plainText).toContain("fixture draft")
  expect(called).toHaveLength(1)
  await review(app)
  send(app)
  await visible(app, "It wasn’t resent")
  await app.waitFor(() => reads === 3)
  await visible(app, "Read first-send status")
  expect(called).toHaveLength(2)
  expect(called[0]?.reviewID).not.toBe(called[1]?.reviewID)
  expect(called[0]?.text).toBe(called[1]?.text)
  app.mockInput.pressKey("r", { ctrl: true })
  await app.waitFor(() => reads === 4)
  app.mockInput.pressKey("e", { ctrl: true })
  app.mockInput.pressKey("F3")
  app.mockInput.pressKey("F4")
  app.mockInput.pressKey("F6")
  app.mockInput.pressEnter()
  const frame = await visible(app, "It wasn’t resent")
  expect(frame).not.toContain("Review draft")
  expect(frame).not.toContain("Queued prompts")
  expect(called).toHaveLength(2)
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("n")
  await visible(app, "Ask anything")
  await adopt(app)
  const reopened = await visible(app, "Could not read the first-send status")
  expect(reopened).toContain("It wasn’t resent")
  expect(reopened).not.toContain("Review draft")
  expect(called).toHaveLength(2)
  expect(app.writes).toEqual([])
})

test("mismatched and expired reviews cannot confirm, and a disconnect invalidates the active review", async () => {
  const sends: Review[] = []
  let reviews = 0
  await using app = await fixture({
    policy,
    receipt: async () => ({ status: "not-started" }),
    review: async (draft) => {
      if (++reviews === 1) return ready(draft, { externalSessionID: "different ID" })
      if (reviews === 2) return ready(draft, { expiresAt: Date.now() + 500 })
      return ready(draft)
    },
    confirm: async (value) => {
      sends.push(value)
      return { status: "unknown" }
    },
  })
  await adopt(app)
  await focused(app)
  await app.mockInput.typeText("keep this")
  app.mockInput.pressKey("e", { ctrl: true })
  await visible(app, "did not match")
  expect(sends).toEqual([])
  await review(app)
  await Bun.sleep(550)
  send(app)
  await visible(app, "This review expired")
  expect(sends).toEqual([])
  await review(app)
  app.mockInput.pressArrow("right")
  app.events.disconnect()
  await visible(app, "Sending from this view is unavailable")
  app.mockInput.pressEnter()
  expect(app.captureCharFrame()).not.toContain("Review first external message")
  expect(sends).toEqual([])
  expect(app.writes).toEqual([])
})

test("Escape discards a pending review even if the capability later returns it", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ExternalFirstSendCapability["review"]>>>()
  const calls: { draft: Draft; signal: AbortSignal }[] = []
  const sends: Review[] = []
  await using app = await fixture({
    policy,
    receipt: async () => ({ status: "not-started" }),
    review: async (draft, signal) => {
      calls.push({ draft, signal })
      return calls.length === 1 ? pending.promise : ready(draft)
    },
    confirm: async (value) => {
      sends.push(value)
      return { status: "unknown" }
    },
  })
  try {
    await adopt(app)
    await focused(app)
    await app.mockInput.typeText("retained while waiting")
    app.mockInput.pressKey("e", { ctrl: true })
    await visible(app, "Preparing review")
    app.mockInput.pressEscape()
    await app.waitFor(() => calls[0]?.signal.aborted === true)
    expect(editor(app).plainText).toBe("retained while waiting")
    pending.resolve(ready(calls[0]!.draft))
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("Review first external message")
    await review(app)
    expect(calls).toHaveLength(2)
    expect(sends).toEqual([])
    expect(app.writes).toEqual([])
  } finally {
    if (calls[0]) pending.resolve(ready(calls[0].draft))
  }
})

for (const [receipt, label] of [
  [{ status: "prior-attempt", outcome: "unknown" }, "Its outcome is unknown"],
  [{ status: "prior-attempt", outcome: "acknowledged" }, "acknowledged an earlier wrapper"],
  [{ status: "legacy-receipt" }, "Older local receipt data"],
  [{ status: "reserved" }, "The first send is reserved"],
] as const) {
  test(`receipt ${JSON.stringify(receipt)} never enables the draft`, async () => {
    await using app = await fixture({
      policy,
      receipt: async () => receipt,
      review: async () => {
        throw new Error("unexpected review")
      },
      confirm: async () => {
        throw new Error("unexpected confirm")
      },
    })
    await adopt(app)
    const frame = await visible(app, label)
    expect(frame).not.toContain("Review draft")
    expect(app.renderer.currentFocusedRenderable).not.toBeInstanceOf(TextareaRenderable)
    expect(app.writes).toEqual([])
  })
}

test.each(["disabled", "direct", "wrong-project"])("no injected controls in %s view", async (mode) => {
  const capability: ExternalFirstSendCapability = {
    policy,
    receipt: async () => {
      throw new Error("unexpected receipt")
    },
    review: async () => {
      throw new Error("unexpected review")
    },
    confirm: async () => {
      throw new Error("unexpected confirm")
    },
  }
  await using app = await fixture(
    mode === "disabled" ? undefined : capability,
    mode === "direct",
    mode === "wrong-project" ? "proj_other" : projectID,
  )
  if (mode !== "direct") await adopt(app)
  const frame = await visible(app, "Sending from this view is unavailable")
  expect(frame).not.toContain("Review draft")
  expect(app.destinations).toEqual([])
  expect(app.writes).toEqual([])
})

const sendPath = (op: string) => `${endpoint}/first-send-${op}`
const turnPath = (op: string) => `${endpoint}/send-${op}`
const currentOpenApi = () => Bun.file(new URL("../../protocol/openapi.json", import.meta.url)).json()
const openapi = async () => {
  const document = await currentOpenApi()
  for (const op of ["capability", "review", "confirm", "status", "approval-pending", "approval-reply"])
    delete document.paths[turnPath(op)]
  return document
}
const sendOps = (app: { writes: string[] }) => app.writes.map((route) => route.slice(sendPath("").length))
const exactTarget = { sessionID, adapterID: "fixture", externalSessionID }

test.each([
  ["decline", "deny"],
  ["cancel", "deny"],
  ["cancel", "allow-once"],
  ["decline", "close"],
] as const)("44-column live approval dialog: %s / %s", async (rejectEffect, decision) => {
  const approvalPolicy = {
    ...policy,
    id: "codex-workspace-write-approvals-v2",
    disclosure:
      "Codex runs tools under this server’s Codex policy (workspace-write sandbox with temp dirs excluded, sandboxed shell network is off, on-request approval with user reviewer, goals disabled). Workspace edits run without asking; qualified command escalations ask Allow once or Deny (denying may stop the turn depending on Codex); this approval grants no future permission, unqualified approvals are refused, and denying does not undo prior work.",
  }
  const approvalToken = "7".repeat(64)
  const requestID = crypto.randomUUID()
  const attemptID = crypto.randomUUID()
  const reviewID = crypto.randomUUID()
  const confirm = Promise.withResolvers<Response>()
  const calls: { op: string; body: Record<string, unknown> }[] = []
  const ack = {
    status: "acknowledged",
    stopReason: rejectEffect === "cancel" && decision === "deny" ? "cancelled" : "end_turn",
    multiTurn: false,
    turn: 1,
    attemptID,
  }
  const pending = {
    kind: "command",
    rejectEffect,
    command: "printf '**plain text**'",
    cwd: "/fixture/working-directory",
    reason: "Synthetic reason",
    requestID,
    attemptID,
    expiresAt: Date.now() + 60_000,
  }
  await using app = await fixture(
    undefined,
    false,
    projectID,
    async (url, request) => {
      if (url.pathname === "/openapi.json") return json(await currentOpenApi())
      if (!url.pathname.startsWith(turnPath(""))) return
      const op = url.pathname.slice(turnPath("").length)
      const body = await request.json()
      calls.push({ op, body })
      expect(url.searchParams.toString()).toBe(new URLSearchParams({ directory }).toString())
      if (op === "capability")
        return json({
          canSend: true,
          nextTurn: 1,
          multiTurn: false,
          policy: approvalPolicy,
          approvalMode: "reject-effect-v1",
        })
      if (op === "status") return json({ status: "not-started" })
      if (op === "review")
        return json({
          reviewID,
          attemptID,
          turn: 1,
          policy: approvalPolicy,
          approvalToken,
          expiresAt: Date.now() + 60_000,
        })
      if (op === "confirm") return confirm.promise
      if (op === "approval-pending") return json({ pending })
      if (op === "approval-reply") {
        confirm.resolve(json(ack))
        return json({ applied: true })
      }
    },
    44,
  )
  try {
    await adopt(app)
    await focused(app)
    await app.mockInput.typeText("draft for a command")
    app.mockInput.pressKey("e", { ctrl: true })
    await visible(app, "Review external message — Turn 1")
    send(app)
    const deny = rejectEffect === "cancel" ? "Deny and stop turn" : "Deny"
    const frame = await app.waitForFrame((text) => text.includes("External command approval") && text.includes(deny))
    for (const detail of [pending.command, pending.cwd, pending.reason, deny, "Allow once"])
      expect(frame).toContain(detail)
    expect(frame.replace(/\s+/g, " ")).toContain(
      rejectEffect === "cancel"
        ? "Denying stops this turn in Codex without undoing prior work. Allow once runs only this command and grants no future permission."
        : "Allow once runs only this command and grants no future permission. Deny refuses it without undoing prior work.",
    )
    if (rejectEffect === "decline") expect(frame).not.toContain("Deny and stop turn")
    expect(frame).not.toContain(approvalToken)
    expect(calls.find((call) => call.op === "review")?.body).toEqual({
      ...exactTarget,
      text: "draft for a command",
      approvalMode: "reject-effect-v1",
    })
    expect(calls.find((call) => call.op === "confirm")?.body).toEqual({
      ...exactTarget,
      text: "draft for a command",
      reviewID,
      attemptID,
      turn: 1,
      policy: { id: approvalPolicy.id, revision: approvalPolicy.revision },
      approvalToken,
    })
    expect(calls.find((call) => call.op === "approval-pending")?.body).toEqual({
      ...exactTarget,
      attemptID,
      approvalToken,
    })
    if (decision === "close") {
      app.mockInput.pressEscape()
      await app.waitForFrame(
        (text) => text.includes("Waiting for the harness") && !text.includes("External command approval"),
      )
      app.mockInput.pressKey("x", { ctrl: true })
      app.mockInput.pressKey("n")
      await visible(app, "Ask anything")
      const count = calls.length
      confirm.resolve(json(ack))
      await adopt(app)
      await visible(app, "Read first-send status")
      expect(calls.slice(count).map((call) => call.op)).toEqual(["status"])
      expect(calls.some((call) => call.op === "approval-reply")).toBe(false)
    } else {
      if (decision === "allow-once") app.mockInput.pressArrow("right")
      app.mockInput.pressEnter()
      const outcome = await app.waitForFrame((text) =>
        text.replace(/\s+/g, "").includes(`acknowledgedTurn1(${ack.stopReason})`),
      )
      expect(outcome).not.toContain("External command approval")
      expect(calls.filter((call) => call.op === "approval-reply").map((call) => call.body)).toEqual([
        {
          ...exactTarget,
          attemptID,
          approvalToken,
          requestID,
          decision,
        },
      ])
    }
  } finally {
    confirm.resolve(json(ack))
  }
})

test.each([
  [["approval-pending"], { approvalMode: "reject-effect-v1" }],
  [["approval-reply"], {}],
  [["approval-pending", "approval-reply"], { approvalMode: "reject-effect-v1" }],
  [[], { approvalMode: "unknown-version" }],
  [[], { interactiveApprovals: true }],
] as const)("locks an unsupported approval offer (%j / %j)", async (omitted, mode) => {
  const document = await currentOpenApi()
  for (const op of omitted) delete document.paths[turnPath(op)]
  await using app = await fixture(undefined, false, projectID, async (url) => {
    if (url.pathname === "/openapi.json") return json(document)
    if (url.pathname === turnPath("capability"))
      return json({ canSend: true, nextTurn: 1, multiTurn: false, policy, ...mode })
    if (url.pathname === turnPath("status")) return json({ status: "not-started" })
  })
  await adopt(app)
  await app.waitFor(() => app.writes.includes(turnPath("status")))
  expect(await visible(app, "Sending from this view is unavailable")).not.toContain("Review draft")
  expect(app.writes).toEqual([turnPath("capability"), turnPath("status")])
})

test("source ignores unsafe and cross-attempt details, then drops approval access independently of confirm", async () => {
  const controller = new AbortController()
  const view = new AbortController()
  const active = Promise.withResolvers<LiveApproval>()
  const pendingPoll = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<Response>()
  const attemptID = crypto.randomUUID()
  const requestID = crypto.randomUUID()
  const approvalToken = "4".repeat(64)
  let confirmSignal: AbortSignal | null | undefined
  let lastPollSignal: AbortSignal | null | undefined
  let current = true
  let polls = 0
  let replies = 0
  const destination = { ...exactTarget, directory, projectID, server: "http://fixture.invalid" }
  const pending = {
    kind: "command",
    rejectEffect: "decline",
    command: "printf safe",
    cwd: directory,
    reason: "OK",
    attemptID,
    requestID,
    expiresAt: Date.now() + 10_000,
  }
  const variants = [
    { ...pending, command: "a\u202eb" },
    { ...pending, cwd: "relative" },
    { ...pending, reason: "é".repeat(257) },
    { ...pending, attemptID: crypto.randomUUID() },
    { ...pending, rejectEffect: undefined },
    { ...pending, rejectEffect: "deny" },
    pending,
    { ...pending, rejectEffect: "cancel" }, // Same ID with a changed effect must never relabel the live decision.
    pending,
  ]
  const fetch = Object.assign(
    async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
      const request = new Request(input, init)
      const op = new URL(request.url).pathname.slice(turnPath("").length)
      if (op === "capability")
        return json({ canSend: true, policy, nextTurn: 1, multiTurn: false, approvalMode: "reject-effect-v1" })
      if (op === "review")
        return json({
          policy,
          reviewID: crypto.randomUUID(),
          attemptID,
          turn: 1,
          expiresAt: Date.now() + 10_000,
          approvalToken,
        })
      if (op === "confirm") {
        confirmSignal = init?.signal
        return settled.promise
      }
      if (op === "approval-pending") {
        lastPollSignal = init?.signal
        const count = polls++
        if (count < variants.length) return json({ pending: variants[count] })
        pendingPoll.resolve()
        return new Promise<Response>((resolve) =>
          request.signal.addEventListener("abort", () => resolve(json({ pending })), { once: true }),
        )
      }
      replies++
      return json({ applied: true })
    },
    { preconnect() {} },
  )
  const source = await loadExternalFirstSend({
    destination,
    signal: controller.signal,
    current: () => current,
    sendSupported: true,
    approvalEndpoints: "complete",
    fetch,
  })
  const reviewed = await source?.review({ ...destination, text: "fixture" }, view.signal)
  if (reviewed?.status !== "ready" || !source) throw new Error("Missing fixture review")
  expect(JSON.stringify(reviewed)).not.toContain(approvalToken)
  const shown: (string | null)[] = []
  const result = source.confirm(reviewed.review, {
    signal: view.signal,
    show(request) {
      shown.push(request?.rejectEffect ?? null)
      if (request) active.resolve(request)
    },
  })
  try {
    const request = await active.promise
    await pendingPoll.promise
    expect(shown).toEqual(["decline", null])
    await request.reply("deny")
    expect(replies).toBe(0)
    current = false
    controller.abort()
    expect(lastPollSignal?.aborted).toBe(true)
    expect(confirmSignal?.aborted ?? false).toBe(false)
    await request.reply("allow-once")
    expect(replies).toBe(0)
    expect(polls).toBe(variants.length + 1)
    settled.resolve(json({ status: "acknowledged", stopReason: "end_turn", attemptID, turn: 1, multiTurn: false }))
    await expect(result).rejects.toThrow("unavailable") // Don't render a reply from a departed server.
  } finally {
    controller.abort()
    settled.resolve(json({ status: "unknown", attemptID, turn: 1 }))
  }
})

test("v2 shows an unsaved plain-text reply and recovers a dropped later confirm only by exact attempt and turn", async () => {
  const operations: string[] = []
  const reviewed: { text: string; reviewID: string; attemptID: string; turn: number }[] = []
  const confirms: unknown[] = []
  let turn = 1
  let status: object | undefined = { status: "not-started" }
  const ack = (turn: number, attemptID: string) => ({
    status: "acknowledged",
    turn,
    attemptID,
    multiTurn: true,
    stopReason: "end_turn",
  })
  await using app = await fixture(undefined, false, projectID, async (url, request) => {
    if (url.pathname === "/openapi.json") return json(await currentOpenApi())
    if (!url.pathname.startsWith(turnPath(""))) return
    const op = url.pathname.slice(turnPath("").length)
    operations.push(op)
    if (op === "capability") return json({ canSend: true, nextTurn: turn, multiTurn: true, policy })
    if (op === "status") return status ? json(status) : new Response(null, { status: 503 })
    if (op === "review") {
      const { text } = await request.json()
      const review = { text, reviewID: crypto.randomUUID(), attemptID: crypto.randomUUID(), turn }
      reviewed.push(review)
      const { text: _text, ...publicReview } = review
      return json({ ...publicReview, expiresAt: Date.now() + 60_000, policy })
    }
    if (op === "confirm") {
      const body = await request.json()
      confirms.push(body)
      if (body.turn === 1) {
        status = ack(body.turn, body.attemptID)
        turn = 2
        return json({ ...status, replyText: "**literal reply**\n(no markdown)", replyTruncated: true })
      }
      // The request was admitted, but the full confirm response never arrived.
      return new Response('{"status":', { headers: { "content-type": "application/json" } })
    }
  })
  await adopt(app)
  await focused(app)
  await app.mockInput.typeText("first draft")
  app.mockInput.pressKey("e", { ctrl: true })
  await visible(app, "Review external message — Turn 1")
  send(app)
  const first = await visible(app, "Compose next message")
  expect(first).toContain("acknowledged Turn 1")
  expect(first).toContain("Reply from Fixture CLI (not saved by OpenCode)")
  expect(first).toContain("**literal reply**")
  expect(first).toContain("Reply shortened")
  expect(first).not.toContain("Review draft")
  expect(operations).toEqual(["capability", "status", "review", "confirm"])
  app.mockInput.pressKey("n", { ctrl: true })
  await focused(app)
  expect(operations.slice(-2).sort()).toEqual(["capability", "status"])
  expect(editor(app).plainText).toBe("")
  await app.mockInput.typeText("second draft")
  app.mockInput.pressKey("e", { ctrl: true })
  expect(await visible(app, "Review external message — Turn 2")).toContain("Harness policy:")
  app.mockInput.pressEnter() // Cancel is the default again.
  await focused(app)
  expect(confirms).toHaveLength(1)
  app.mockInput.pressKey("e", { ctrl: true })
  await visible(app, "Review external message — Turn 2")
  send(app)
  await app.waitFor(() => confirms.length === 2 && operations.at(-1) === "status")
  const uncertain = await visible(app, "It wasn’t resent")
  expect(uncertain).not.toContain("Compose next message")
  expect(uncertain).not.toContain("Review draft")
  expect(confirms).toEqual(
    [reviewed[0], reviewed[2]].map((review) => ({ ...exactTarget, ...review, policy: identity })),
  )
  const beforeReopen = operations.length
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("n")
  await visible(app, "Ask anything")
  await adopt(app)
  expect(await visible(app, "Read first-send status")).toContain("It wasn’t resent")
  expect(operations.slice(beforeReopen)).toEqual(["status"])
  const attempt = reviewed[2]!
  for (const result of [
    ack(2, reviewed[1]!.attemptID),
    ack(3, attempt.attemptID),
    { status: "reserved", turn: 2, attemptID: attempt.attemptID },
    { status: "unknown", turn: 2, attemptID: attempt.attemptID },
    undefined,
  ]) {
    status = result
    const before = operations.length
    app.mockInput.pressKey("r", { ctrl: true })
    await app.waitFor(() => operations.length > before)
    const frame = await visible(app, "Read first-send status")
    expect(frame).toContain("It wasn’t resent")
    expect(frame).not.toContain("Compose next message")
    expect(frame).not.toContain("Review draft")
    app.mockInput.pressKey("n", { ctrl: true })
    app.mockInput.pressKey("e", { ctrl: true })
    expect(operations.slice(before)).toEqual(["status"])
  }
  status = { ...ack(2, attempt.attemptID), replyText: "unexpected status text must not render" }
  turn = 3
  app.mockInput.pressKey("r", { ctrl: true })
  const recovered = await visible(app, "Only the acknowledgement was recovered")
  expect(recovered).toContain("acknowledged Turn 2")
  expect(recovered).toContain("Compose next message")
  expect(recovered).not.toContain("unexpected status text")
  expect(recovered).not.toContain("It wasn’t resent")
  expect(confirms).toHaveLength(2)
  expect(app.writes.every((route) => route.startsWith(turnPath("")))).toBe(true)
})

test("SDK rejects old, incomplete, unsafe and changed policies before confirming", async () => {
  let capabilityPolicy: unknown
  let reviewPolicy: unknown
  const methods: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const action = new URL(request.url).pathname.slice(sendPath("").length)
      methods.push(action)
      if (action === "capability") return json({ canSend: true, policy: capabilityPolicy })
      if (action === "review")
        return json({ reviewID: crypto.randomUUID(), expiresAt: Date.now() + 5000, policy: reviewPolicy })
      return new Response(null, { status: 400 })
    },
  })
  try {
    const signal = new AbortController().signal
    const destination = { ...exactTarget, projectID, directory, server: server.url.href }
    const load = () => loadExternalFirstSend({ destination, signal, current: () => true })
    const unsafe = [
      undefined,
      identity,
      { ...policy, id: " leading" },
      { ...policy, revision: "A".repeat(64) },
      { ...policy, disclosure: " " },
      { ...policy, disclosure: "x".repeat(513) },
      { ...policy, disclosure: "Clean\x1b[2Jtext" },
      { ...policy, disclosure: "Clean\u202Etext" },
      { ...policy, disclosure: "Clean\u2028text" },
      { ...policy, disclosure: "Clean\uFE0Ftext" },
      { ...policy, disclosure: "Clean\uD800text" },
    ]
    for (const value of unsafe) {
      capabilityPolicy = value
      expect(await load()).toBeUndefined()
    }
    expect(methods).toEqual(unsafe.map(() => "capability"))
    methods.length = 0
    capabilityPolicy = policy
    const capability = await load()
    if (!capability) throw new Error("expected fixture capability")
    const variants = [
      ...unsafe,
      { ...policy, id: "fixture.other" },
      { ...policy, revision: "c".repeat(64) },
      { ...policy, disclosure: `${policy.disclosure} Changed.` },
    ]
    for (const value of variants) {
      reviewPolicy = value
      await expect(capability.review({ ...destination, text: "fixture draft" }, signal)).rejects.toThrow("unavailable")
    }
    expect(methods).toEqual(["capability", ...variants.map(() => "review")])
  } finally {
    server.stop(true)
  }
})

test("narrow SDK review shows the full disclosure beside the actions and fails closed when it cannot fit", async () => {
  const narrowPolicy = {
    ...policy,
    disclosure: `${policy.disclosure} ${"Additional fixture disclosure. ".repeat(10)} Final policy sentence.`,
  }
  let reviewPolicy: unknown = { ...narrowPolicy, disclosure: "An unreviewed change." }
  const confirms: unknown[] = []
  const target = { ...exactTarget, policy: identity, text: "narrow draft" }
  const reviewID = crypto.randomUUID()
  await using app = await fixture(
    undefined,
    false,
    projectID,
    async (url, request) => {
      if (url.pathname === "/openapi.json") return json(await openapi())
      if (url.pathname === sendPath("capability")) return json({ canSend: true, policy: narrowPolicy })
      if (url.pathname === sendPath("status")) return json({ status: "not-started" })
      if (url.pathname === sendPath("review"))
        return json({ reviewID, expiresAt: Date.now() + 5000, policy: reviewPolicy })
      if (url.pathname === sendPath("confirm")) {
        confirms.push(await request.json())
        return json({ status: "acknowledged", stopReason: "end_turn" })
      }
    },
    44,
  )
  await adopt(app)
  await focused(app)
  await app.mockInput.typeText(target.text)
  app.mockInput.pressKey("e", { ctrl: true })
  const rejected = await visible(app, "Could not prepare a review.")
  expect(rejected).not.toContain("Send once")
  reviewPolicy = narrowPolicy
  const frame = await review(app)
  const compact = (value: string) => value.replace(/\s/g, "")
  expect(compact(frame)).toContain(compact(`Harness policy: ${narrowPolicy.disclosure} Cancel Send once`))
  expect(frame).toContain("Cancel")
  expect(frame).toContain("Send once")
  app.mockInput.pressEnter()
  await focused(app)
  expect(editor(app).plainText).toBe(target.text)
  expect(confirms).toEqual([])

  await review(app)
  app.mockInput.pressArrow("right")
  app.resize(44, 20)
  const tooSmall = await visible(app, "Enlarge the terminal")
  expect(tooSmall).not.toContain("Send once")
  app.resize(44, 38)
  await visible(app, "Send once")
  app.mockInput.pressEnter() // Cancel is again the default after a resize hid Send once.
  await focused(app)
  expect(confirms).toEqual([])
  await review(app)
  send(app)
  await visible(app, "acknowledged")
  expect(confirms).toEqual([{ ...target, reviewID }])
})

test.each(["policy-changed", "policy-unverified"])("SDK refusal %s does not retry or fall back", async (reason) => {
  await using app = await fixture(undefined, false, projectID, async (url) => {
    if (url.pathname === "/openapi.json") return json(await openapi())
    if (url.pathname === sendPath("capability")) return json({ canSend: true, policy })
    if (url.pathname === sendPath("status")) return json({ status: "not-started" })
    if (url.pathname === sendPath("review"))
      return json({ reviewID: crypto.randomUUID(), expiresAt: Date.now() + 5000, policy })
    if (url.pathname === sendPath("confirm"))
      return json({ _tag: "ExternalFirstSendRejectedError", reason, message: "not shown" }, { status: 409 })
  })
  await adopt(app)
  await focused(app)
  await app.mockInput.typeText("fixture draft")
  await review(app)
  send(app)
  const frame = await visible(app, "No prompt was attempted.")
  expect(frame).toContain(reason === "policy-changed" ? "policy changed" : "policy could not be verified")
  expect(frame).not.toContain("not shown")
  expect(frame).not.toContain("Review draft")
  app.mockInput.pressKey("e", { ctrl: true })
  app.mockInput.pressKey("F4")
  app.mockInput.pressEnter()
  expect(sendOps(app)).toEqual(["capability", "status", "review", "confirm"])
})

test("selected SDK wire: busy needs status and a new review, lost reply reads status but cannot resend", async () => {
  const text = " exact first \n\nsecond "
  let reviewCount = 0
  let confirmCount = 0
  let lost = false
  let targetOK = true
  let exactDraftOK = true
  let tokenOK = true
  let policyOK = true
  let token = ""
  await using app = await fixture(undefined, false, projectID, async (url, request) => {
    if (url.pathname === "/openapi.json") return json(await openapi())
    if (!url.pathname.startsWith(sendPath(""))) return
    const action = url.pathname.slice(sendPath("").length)
    const body = await request.json()
    const keys = Object.keys(body).sort().join(",")
    targetOK &&=
      request.method === "POST" &&
      url.searchParams.size === 1 &&
      url.searchParams.get("directory") === directory &&
      Object.entries(exactTarget).every(([key, value]) => body[key] === value)
    if (action === "capability" || action === "status") targetOK &&= keys === "adapterID,externalSessionID,sessionID"
    if (action === "capability") return json({ canSend: true, policy })
    if (action === "status") return json({ status: lost ? "unknown" : confirmCount ? "not-attempted" : "not-started" })
    if (action === "review") {
      reviewCount++
      exactDraftOK &&= keys === "adapterID,externalSessionID,sessionID,text" && body.text === text
      token = crypto.randomUUID()
      return json({ reviewID: token, expiresAt: Date.now() + 120_000, policy })
    }
    if (action === "confirm") {
      confirmCount++
      exactDraftOK &&= keys === "adapterID,externalSessionID,policy,reviewID,sessionID,text" && body.text === text
      tokenOK &&= body.reviewID === token
      policyOK &&=
        Object.keys(body.policy ?? {})
          .sort()
          .join(",") === "id,revision" &&
        body.policy.id === identity.id &&
        body.policy.revision === identity.revision
      if (confirmCount === 1)
        return json(
          { _tag: "ExternalFirstSendRejectedError", reason: "busy", message: "fixture busy" },
          { status: 409 },
        )
      lost = true
      // Start a successful HTTP response, then drop its body before the SDK can decode it.
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"status":'))
            queueMicrotask(() => controller.error(new Error("fixture lost reply")))
          },
        }),
        { headers: { "content-type": "application/json" } },
      )
    }
    return new Response(null, { status: 400 })
  })
  await adopt(app)
  await focused(app)
  await app.mockInput.typeText(" exact first ")
  app.mockInput.pressEnter()
  app.mockInput.pressEnter()
  await app.mockInput.typeText("second ")
  await review(app)
  app.mockInput.pressEnter()
  await focused(app)
  expect(sendOps(app)).toEqual(["capability", "status", "review"])
  await review(app)
  send(app)
  await visible(app, "Close the session in its original harness")
  expect(editor(app)).not.toBeInstanceOf(TextareaRenderable)
  app.mockInput.pressKey("e", { ctrl: true })
  expect(reviewCount).toBe(2)
  app.mockInput.pressKey("r", { ctrl: true })
  await focused(app)
  expect(editor(app).plainText === text).toBe(true)
  await review(app)
  send(app)
  await visible(app, "It wasn’t resent")
  await app.waitFor(() => sendOps(app).at(-1) === "status")
  const frame = await visible(app, "Read first-send status")
  expect(frame).not.toContain("Review draft")
  app.mockInput.pressKey("F4")
  app.mockInput.pressKey("e", { ctrl: true })
  app.mockInput.pressEnter()
  expect(sendOps(app)).toEqual([
    "capability",
    "status",
    "review",
    "review",
    "confirm",
    "status",
    "review",
    "confirm",
    "status",
  ])
  expect(targetOK && exactDraftOK && tokenOK && policyOK).toBe(true)
})

test.each(["missing-operation", "denied", "malformed", "prior", "scope-mismatch", "direct"])(
  "SDK production affordance fails closed: %s",
  async (mode) => {
    const projection = await openapi()
    if (mode === "missing-operation") delete projection.paths[sendPath("confirm")]
    await using app = await fixture(
      undefined,
      mode === "direct",
      mode === "scope-mismatch" ? "proj_wrong" : projectID,
      (url) => {
        if (url.pathname === "/openapi.json") return json(projection)
        if (url.pathname === sendPath("capability")) return json({ canSend: mode === "malformed" ? "true" : false })
        if (url.pathname === sendPath("status"))
          return mode === "prior"
            ? json({ status: "prior-attempt", outcome: "acknowledged" })
            : json({ _tag: "ExternalFirstSendUnavailableError", message: "fixture unavailable" }, { status: 404 })
      },
    )
    if (mode !== "direct") await adopt(app)
    if (mode === "denied" || mode === "prior") await app.waitFor(() => sendOps(app).at(-1) === "status")
    if (mode === "malformed") await app.waitFor(() => sendOps(app).at(-1) === "capability")
    const frame = await visible(
      app,
      mode === "prior" ? "acknowledged an earlier wrapper" : "Sending from this view is unavailable",
    )
    expect(frame).not.toContain("Review draft")
    expect(sendOps(app)).toEqual(
      mode === "prior" || mode === "denied" ? ["capability", "status"] : mode === "malformed" ? ["capability"] : [],
    )
  },
)

test("first-send SDK rejects redirects and stale or altered confirmations without disclosing the draft", async () => {
  const methods: string[] = []
  let current = true
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      methods.push("other-server")
      return json({ status: "acknowledged", stopReason: "end_turn" })
    },
  })
  const selected = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      methods.push(path.slice(sendPath("").length))
      if (path === sendPath("capability")) return json({ canSend: true, policy })
      if (path === sendPath("review"))
        return json({ reviewID: crypto.randomUUID(), expiresAt: Date.now() + 5000, policy })
      return Response.redirect(new URL(sendPath("confirm"), other.url), 307)
    },
  })
  try {
    const signal = new AbortController().signal
    const destination = { ...exactTarget, projectID, directory, server: selected.url.href }
    const capability = await loadExternalFirstSend({ destination, signal, current: () => current })
    if (!capability) throw new Error("expected selected first-send fixture capability")
    const draft = { ...destination, text: "synthetic only" }
    const reviewed = await capability.review(draft, signal)
    if (reviewed.status !== "ready") throw new Error("expected a fixture review")
    await expect(capability.confirm({ ...reviewed.review, text: "different" })).rejects.toThrow("unavailable")
    for (const changed of [{ id: "different" }, { revision: "a".repeat(64) }, { disclosure: "Different text." }]) {
      await expect(
        capability.confirm({ ...reviewed.review, policy: { ...reviewed.review.policy, ...changed } }),
      ).rejects.toThrow("unavailable")
    }
    current = false
    await expect(capability.confirm(reviewed.review)).rejects.toThrow("unavailable")
    current = true
    await expect(capability.confirm(reviewed.review)).rejects.toThrow("unavailable")
    await expect(capability.confirm(reviewed.review)).rejects.toThrow("unavailable")
    expect(methods).toEqual(["capability", "review", "confirm"])
  } finally {
    await Promise.all([selected.stop(true), other.stop(true)])
  }
})

test("a delayed SDK approval cannot mount controls after the selected connection is replaced", async () => {
  const probe = Promise.withResolvers<void>()
  const refreshed = Promise.withResolvers<void>()
  let reconnecting = false
  await using app = await fixture(undefined, false, projectID, async (url) => {
    if (url.pathname === "/openapi.json") return json(await openapi())
    if (url.pathname === sendPath("capability")) {
      await probe.promise
      return json({ canSend: true, policy })
    }
    if (url.pathname === sendPath("status")) return json({ status: "not-started" })
    if (reconnecting && url.pathname === `/api/session/${sessionID}`) {
      await refreshed.promise
      return json({ data: info })
    }
  })
  try {
    await adopt(app)
    await app.waitFor(() => sendOps(app).at(-1) === "capability")
    reconnecting = true
    app.events.disconnect()
    await visible(app, "Checking session access")
    probe.resolve()
    refreshed.resolve()
    await visible(app, "Sending from this view is unavailable")
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("Review draft")
    expect(sendOps(app)).toEqual(["capability"])
  } finally {
    probe.resolve()
    refreshed.resolve()
  }
})
