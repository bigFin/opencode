import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import type { ExternalFirstSendCapability, FirstSendDestination } from "../src/component/external-first-send"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const endpoint = "/api/experimental/external-session"
const sessionID = "ses_confirm_fixture"
const externalSessionID = " Exact/Fixture:007 "
const projectID = "proj_test"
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

async function fixture(capability?: ExternalFirstSendCapability, direct = false, wrapperProject = projectID) {
  const writes: string[] = []
  const destinations: FirstSendDestination[] = []
  const app = await createAppFixture({
    width: 115,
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
    fetch: (url, request) => {
      if (request.method !== "GET" && url.pathname !== `${endpoint}/open` && !url.pathname.endsWith("/view"))
        writes.push(url.pathname)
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
  await visible(app, "does not list sessions")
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
    review: { ...draft, reviewID: crypto.randomUUID(), expiresAt: Date.now() + 120_000, ...extra },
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
      "Send to Fixture CLI",
    ])
      expect(frame).toContain(label)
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
    receipt: async () => {
      reads++
      if (reads === 3) throw new Error("fixture status unavailable")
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
  await focused(app)
  expect(editor(app).plainText).toContain("fixture draft")
  expect(called).toHaveLength(1)
  await review(app)
  send(app)
  await visible(app, "It wasn’t resent")
  expect(called).toHaveLength(2)
  expect(called[0]?.reviewID).not.toBe(called[1]?.reviewID)
  expect(called[0]?.text).toBe(called[1]?.text)
  app.mockInput.pressKey("r", { ctrl: true })
  await app.waitFor(() => reads === 2)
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
