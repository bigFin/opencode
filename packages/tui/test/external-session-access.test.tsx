import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { classifySessionProjection } from "../src/context/session-access"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json, sessionReadOnlyProjection } from "./fixture/tui-client"

const wrapperID = "ses_external_fixture"
const nativeID = "ses_ordinary_fixture"
const externalID = "  Fixture/Original:007  "
const endpoint = "/api/experimental/external-session"
const scope = { directory, workspaceID: null, projectID: "proj_test" }
const config = {
  animations: false,
  keybinds: {
    "session.queued_prompts": "f3",
    "prompt.submit": "f4",
    "session.compact": "f5",
    "terminal.toggle": "f6",
    "session.tab.close": "f8",
  },
} as const

function session(id: string, title: string, readOnly = false) {
  return {
    id,
    title,
    projectID: scope.projectID,
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
    ...(readOnly ? { experimental: { readOnly: true } } : {}),
  }
}

function writes(pathname: string, request: Request) {
  return request.method !== "GET" && pathname.startsWith("/api/session") && !pathname.endsWith("/view")
}

async function tryComposer(setup: Awaited<ReturnType<typeof createAppFixture>>) {
  expect(setup.renderer.currentFocusedRenderable).not.toBeInstanceOf(TextareaRenderable)
  await setup.mockInput.typeText("fixture bypass text")
  setup.mockInput.pressEnter()
  setup.mockInput.pressKey("F3")
  setup.mockInput.pressKey("F4")
  setup.mockInput.pressKey("F5")
  setup.mockInput.pressKey("F6")
  setup.mockInput.pressKey("b", { ctrl: true })
  for (const command of ["prompt.submit", "session.queued_prompts", "session.compact", "terminal.toggle"]) {
    setup.events.emit({
      type: "tui.command.execute",
      id: `evt_${crypto.randomUUID()}`,
      created: Date.now(),
      location: { directory },
      data: { command },
    })
  }
  const observed = `Checked ${crypto.randomUUID().slice(0, 8)}`
  setup.events.emit({
    type: "tui.toast.show",
    id: `evt_${crypto.randomUUID()}`,
    created: Date.now(),
    location: { directory },
    data: { message: observed, variant: "info" },
  })
  await setup.waitForFrame((frame) => frame.includes(observed))
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).not.toContain("fixture bypass text")
  expect(frame).not.toContain("Queued prompts")
}

const document = () => Bun.file(new URL("../../protocol/openapi.json", import.meta.url)).json()

// The pre-marker server used the same envelope with Session.Info, which
// remains in the current document for ordinary list responses.
async function legacyDocument() {
  const stock = await document()
  for (const route of Object.keys(stock.paths)) {
    if (route === endpoint || route.startsWith(`${endpoint}/`)) delete stock.paths[route]
  }
  delete stock.components.schemas["Session.ReadInfo"]
  stock.paths["/api/session/{sessionID}"].get.responses[200].content["application/json"].schema.properties.data.$ref =
    "#/components/schemas/Session.Info"
  return stock
}

test("classifies the advertised session GET and keeps incomplete documents out of the legacy path", async () => {
  const marked = await document()
  const legacy = await legacyDocument()
  expect(classifySessionProjection(marked)).toEqual({
    kind: "marked",
    restore: true,
    firstSend: true,
    send: true,
    approvalEndpoints: "complete",
  })
  expect(classifySessionProjection(legacy)).toEqual({ kind: "legacy", restore: false })
  expect(classifySessionProjection({ components: marked.components }).kind).toBe("unknown")
  const get = legacy.paths["/api/session/{sessionID}"].get
  expect(classifySessionProjection({ ...legacy, paths: { "/api/session/{sessionID}": { get: {} } } }).kind).toBe(
    "unknown",
  )
  expect(
    classifySessionProjection({ ...legacy, paths: { "/api/session/{sessionID}": { get }, [`${endpoint}/open`]: {} } })
      .kind,
  ).toBe("incompatible")
  legacy.components.schemas["Session.ReadInfo"] = marked.components.schemas["Session.ReadInfo"]
  expect(classifySessionProjection(legacy).kind).toBe("unknown")
})

test.each(["stock", "modern"])("flag-off %s session waits for an exact read, then Enter sends once", async (kind) => {
  const id = `ses_legacy_${crypto.randomUUID()}`
  const projection = kind === "stock" ? await legacyDocument() : await document()
  const gate = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<unknown>()
  const writesSeen: string[] = []
  const location = { directory, project: { id: scope.projectID, directory, canonical: directory } }
  await using setup = await createAppFixture({
    args: { sessionID: id },
    config: { ...config, tabs: { mode: "off" } },
    fetch: async (url, request) => {
      if (url.pathname === "/openapi.json") return json(projection)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fixture", name: "Fixture" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "draft", providerID: "fixture", name: "Draft", variants: [] }] })
      if (writes(url.pathname, request)) writesSeen.push(url.pathname)
      if (url.pathname === `/api/session/${id}/model`) return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${id}/prompt`) {
        sent.resolve(await request.json())
        return json({ data: {} })
      }
      if (url.pathname === `/api/session/${id}`) {
        await gate.promise
        return json({
          data: {
            ...session(id, "Stock fixture"),
            agent: "build",
            model: { providerID: "fixture", id: "draft" },
          },
        })
      }
      if (url.pathname.startsWith(`/api/session/${id}/`)) return json({ data: [], cursor: {} })
    },
  })
  try {
    await setup.waitForFrame((frame) => frame.includes("Checking session access"))
    await tryComposer(setup)
    expect(writesSeen).toEqual([])
    gate.resolve()
    await setup.waitForFrame(
      (frame) => frame.includes("Draft") && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    )
    await setup.mockInput.typeText("legacy keyboard fixture")
    setup.mockInput.pressEnter()
    expect(await sent.promise).toMatchObject({ text: "legacy keyboard fixture" })
    expect(writesSeen).toEqual([`/api/session/${id}/model`, `/api/session/${id}/prompt`])
  } finally {
    gate.resolve()
  }
})

test.each(["http-error", "partial", "malformed-read"])(
  "%s blocks composer and cannot trigger external discovery",
  async (mode) => {
    const stock = await legacyDocument()
    let probeUnavailable = mode === "http-error"
    if (mode === "partial") stock.paths[endpoint] = { get: {} }
    const requests: string[] = []
    await using setup = await createAppFixture({
      args: { sessionID: wrapperID },
      config: { ...config, ...(mode === "partial" ? { experimental: { external_session_restore: true } } : {}) },
      height: 35,
      fetch: (url, request) => {
        if (writes(url.pathname, request) || url.pathname.startsWith(endpoint)) requests.push(url.pathname)
        if (url.pathname === "/openapi.json")
          return probeUnavailable ? new Response(null, { status: 404 }) : json(stock)
        if (url.pathname === "/api/session") return json({ data: [session(nativeID, "Native fixture")], cursor: {} })
        if (url.pathname === `/api/session/${wrapperID}`)
          return json({ data: mode === "malformed-read" ? { id: wrapperID } : session(wrapperID, "Unmarked fixture") })
        if (url.pathname === `/api/session/${wrapperID}/message`) return json({ data: [], cursor: {} })
        if (url.pathname.startsWith(`/api/session/${wrapperID}/`)) return json({ data: [] })
      },
    })
    await setup.waitForFrame((frame) => frame.includes("Could not verify"))
    await tryComposer(setup)
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitForFrame((frame) => frame.includes("Commands"))
    await setup.mockInput.typeText("Switch session")
    setup.mockInput.pressEnter()
    const picker = await setup.waitForFrame((frame) => frame.includes("Native fixture"))
    expect(picker).not.toContain("External harnesses")
    if (probeUnavailable) {
      setup.mockInput.pressEscape()
      await setup.waitForFrame((frame) => frame.includes("Could not verify") && !frame.includes("Native fixture"))
      probeUnavailable = false
      setup.mockInput.pressKey("r")
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
    }
    expect(requests).toEqual([])
  },
)

test("opt-in picker adopts only the returned wrapper ID, then rechecks it after reopening", async () => {
  const requests: { path: string; method: string; query: string; body?: unknown }[] = []
  const sessionWrites: string[] = []
  const first = Promise.withResolvers<void>()
  const reopen = Promise.withResolvers<void>()
  let opens = 0
  let phase = "first"
  await using setup = await createAppFixture({
    config: { ...config, experimental: { external_session_restore: true }, tabs: { mode: "on" } },
    height: 35,
    fetch: async (url, request) => {
      if (writes(url.pathname, request)) sessionWrites.push(url.pathname)
      if (url.pathname === endpoint || url.pathname === `${endpoint}/open`) {
        requests.push({
          path: url.pathname,
          method: request.method,
          query: url.search,
          body: request.method === "POST" ? await request.json() : undefined,
        })
      }
      if (url.pathname === endpoint)
        return json({
          location: scope,
          data: { adapters: [{ id: "fixture", name: "Fixture CLI", exactID: true, listing: false }] },
        })
      if (url.pathname === `${endpoint}/open`) {
        if (++opens === 1) return json({ location: scope, data: { sessionID: wrapperID, adapterID: "fixture" } })
        return json({
          location: scope,
          data: {
            sessionID: wrapperID,
            adapterID: "fixture",
            externalSessionID: externalID,
            readOnly: true,
            history: "unavailable",
          },
        })
      }
      if (url.pathname === `/api/session/${wrapperID}` && request.method === "GET") {
        requests.push({ path: url.pathname, method: request.method, query: url.search })
        await (phase === "first" ? first.promise : reopen.promise)
        // Simulate a dropped marker after a reopening, even though the schema is advertised.
        return json({ data: session(wrapperID, "Adopted fixture", phase === "first") })
      }
      if (url.pathname === `/api/session/${wrapperID}/message`) return json({ data: [], cursor: {} })
      if ([`/api/session/${wrapperID}/inbox`, `/api/session/${wrapperID}/permission`].includes(url.pathname))
        return json({ data: [] })
      if (url.pathname === "/api/session") return json({ data: [session(nativeID, "Native fixture")], cursor: {} })
    },
  })
  try {
    await setup.waitForFrame((frame) => frame.includes("commands"))
    setup.mockInput.pressKey("p", { ctrl: true })
    await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
    await setup.mockInput.typeText("Switch session")
    await setup.waitForFrame((frame) => frame.includes("Switch session"))
    setup.mockInput.pressEnter()
    const native = await setup.waitForFrame(
      (frame) => frame.includes("External harnesses") && frame.includes("Native fixture"),
    )
    expect(native).not.toContain("Choose a harness")
    setup.mockInput.pressKey("t", { ctrl: true })
    await setup.waitForFrame((frame) => frame.includes("Choose a harness"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("does not list sessions"))
    setup.mockInput.pressKey("e", { ctrl: true })
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Review exact ID") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
    await setup.mockInput.typeText(externalID)
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Open existing session"))
    expect(requests).toHaveLength(1)
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("different or incomplete binding"))
    expect(requests.some((request) => request.path === `/api/session/${wrapperID}`)).toBe(false)
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Checking session access") && frame.includes(wrapperID))
    await tryComposer(setup)
    expect(requests.slice(0, 2)).toEqual([
      { path: endpoint, method: "GET", query: "?directory=%2Ftmp%2Fopencode%2Fpackages%2Ftui", body: undefined },
      {
        path: `${endpoint}/open`,
        method: "POST",
        query: "?directory=%2Ftmp%2Fopencode%2Fpackages%2Ftui",
        body: { adapterID: "fixture", externalSessionID: externalID },
      },
    ])
    expect(requests.some((request) => request.path === `/api/session/${wrapperID}`)).toBe(true)
    first.resolve()
    const adopted = await setup.waitForFrame((frame) => frame.includes("Read-only external session"))
    expect(adopted).toContain("Continues in Fixture CLI")
    expect(adopted).toContain("Earlier messages aren’t shown")
    expect(adopted).toContain(externalID.trim())
    await tryComposer(setup)
    expect(sessionWrites).toEqual([])

    phase = "reopen"
    const before = requests.length
    setup.mockInput.pressKey("F8")
    await setup.waitForFrame((frame) => !frame.includes("Adopted fixture") && frame.includes("Ask anything"))
    setup.mockInput.pressKey("t", { ctrl: true, shift: true })
    await setup.waitForFrame((frame) => frame.includes("Checking session access"))
    await tryComposer(setup)
    expect(requests.length).toBeGreaterThan(before)
    reopen.resolve()
    await setup.waitForFrame((frame) => frame.includes("Could not verify that this session is writable"))
    await tryComposer(setup)
    expect(sessionWrites).toEqual([])
    expect(requests.filter((request) => request.path === `${endpoint}/open`)).toHaveLength(2)
  } finally {
    first.resolve()
    reopen.resolve()
  }
})

test("browse-only Codex leaves existing local wrappers reopenable without contacting external open", async () => {
  const external: string[] = []
  const sessionWrites: string[] = []
  let wrapperReads = 0
  const wrapper = session(wrapperID, "Saved Codex wrapper", true)
  await using setup = await createAppFixture({
    config: { ...config, experimental: { external_session_restore: true }, tabs: { mode: "off" } },
    height: 36,
    fetch: (url, request) => {
      if (writes(url.pathname, request)) sessionWrites.push(url.pathname)
      if (url.pathname.startsWith(endpoint)) external.push(`${request.method} ${url.pathname}`)
      if (url.pathname === endpoint)
        return json({
          location: scope,
          data: { adapters: [{ id: "codex-acp", name: "Codex ACP", exactID: false, listing: true }] },
        })
      if (url.pathname === `${endpoint}/list`)
        return json({
          location: scope,
          data: {
            adapterID: "codex-acp",
            sessions: [{ externalSessionID: externalID, title: "External listing row" }],
          },
        })
      if (url.pathname === `/api/session/${wrapperID}` && request.method === "GET") {
        wrapperReads++
        return json({ data: wrapper })
      }
      if (url.pathname === `/api/session/${wrapperID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session") return json({ data: [wrapper], cursor: {} })
    },
  })
  await setup.waitForFrame((frame) => frame.includes("commands"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
  await setup.mockInput.typeText("Switch session")
  await setup.waitForFrame((frame) => frame.includes("Switch session"))
  setup.mockInput.pressEnter()
  const picker = (frame: string) => frame.includes("Saved Codex wrapper") && frame.includes("External harnesses")
  await setup.waitForFrame(picker)
  setup.mockInput.pressKey("t", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Choose a harness"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes("External listing row") && frame.includes("New restores are unavailable"),
  )
  setup.mockInput.pressEnter()
  setup.mockInput.pressKey("e", { ctrl: true })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Open existing session")
  expect(wrapperReads).toBe(0)
  setup.mockInput.pressKey("t", { ctrl: true })
  await setup.waitForFrame(picker)
  setup.mockInput.pressEnter()
  const reopened = await setup.waitForFrame((frame) => frame.includes("Read-only external session"))
  expect(reopened).toContain(wrapperID)
  expect(wrapperReads).toBeGreaterThan(0)
  await tryComposer(setup)
  expect(external).toEqual([`GET ${endpoint}`, `POST ${endpoint}/list`])
  expect(sessionWrites).toEqual([])
})

test.each([
  { id: nativeID, readOnly: false },
  { id: wrapperID, readOnly: true },
])("direct open waits for a fresh read and gates the first composer frame: %p", async ({ id, readOnly }) => {
  const unblock = Promise.withResolvers<void>()
  const sessionWrites: string[] = []
  let reads = 0
  await using setup = await createAppFixture({
    config: { ...config, tabs: { mode: "off" } },
    args: { sessionID: id },
    fetch: async (url, request) => {
      if (writes(url.pathname, request)) sessionWrites.push(url.pathname)
      if (url.pathname === `/api/session/${id}` && request.method === "GET") {
        reads++
        await unblock.promise
        return json({ data: session(id, readOnly ? "Direct wrapper" : "Ordinary fixture", readOnly) })
      }
      if (url.pathname === `/api/session/${id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname.startsWith(`/api/session/${id}/`)) return json({ data: [] })
    },
  })
  try {
    expect(setup.captureCharFrame()).not.toContain("Ask anything")
    await setup.waitForFrame((frame) => frame.includes("Checking session access"))
    await tryComposer(setup)
    expect(reads).toBeGreaterThan(0)
    unblock.resolve()
    if (readOnly) {
      await setup.waitForFrame(
        (frame) => frame.includes("Read-only external session") && frame.includes("Earlier messages"),
      )
      await tryComposer(setup)
    } else {
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
      await setup.mockInput.typeText("ordinary draft survives")
      const frame = await setup.waitForFrame((frame) => frame.includes("ordinary draft survives"))
      expect(frame).not.toContain("Read-only external session")
    }
    expect(sessionWrites).toEqual([])
  } finally {
    unblock.resolve()
  }
})

test("unadvertised marker omission and failed or wrong-ID reads never enable composition", async () => {
  await using state = await tmpdir()
  let reply = 0
  let advertised = false
  await using setup = await createAppFixture({
    args: { sessionID: wrapperID },
    config: { ...config, tabs: { mode: "off" } },
    state: state.path,
    fetch: (url) => {
      if (url.pathname === "/openapi.json") return json(advertised ? sessionReadOnlyProjection : {})
      if (url.pathname !== `/api/session/${wrapperID}`) return undefined
      if (reply === 1) return json({ _tag: "SessionNotFoundError", message: "fixture" }, { status: 404 })
      return json({ data: session(reply === 2 ? nativeID : wrapperID, "Fixture", false) })
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Could not verify"))
  await tryComposer(setup)
  reply = 1
  setup.mockInput.pressKey("r")
  await setup.waitForFrame((frame) => frame.includes("Could not read this session"))
  await tryComposer(setup)
  reply = 2
  advertised = true
  setup.mockInput.pressKey("r")
  await setup.waitForFrame((frame) => frame.includes("Could not verify"))
  await tryComposer(setup)
})

test("continue with no previous session leaves the checking placeholder and opens the normal home composer", async () => {
  const reads: string[] = []
  await using setup = await createAppFixture({
    args: { continue: true },
    config: { ...config, tabs: { mode: "off" } },
    fetch: (url) => {
      if (url.pathname.startsWith("/api/session/")) reads.push(url.pathname)
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Ask anything"))
  expect(reads).not.toContain("/api/session/dummy")
})

test("a delayed ordinary read from a dropped connection cannot enable the same ID after reconnect", async () => {
  const stock = await legacyDocument()
  const oldRead = Promise.withResolvers<void>()
  const currentRead = Promise.withResolvers<void>()
  let reads = 0
  const sessionWrites: string[] = []
  await using setup = await createAppFixture({
    args: { sessionID: wrapperID },
    config: { ...config, tabs: { mode: "off" } },
    fetch: async (url, request) => {
      if (writes(url.pathname, request)) sessionWrites.push(url.pathname)
      if (url.pathname === "/openapi.json") return json(stock)
      if (url.pathname !== `/api/session/${wrapperID}`) return undefined
      if (++reads === 1) {
        await oldRead.promise
        return json({ data: session(wrapperID, "Stale ordinary fixture") })
      }
      await currentRead.promise
      return json({ data: session(wrapperID, "Reconnected wrapper", true) })
    },
  })
  try {
    await setup.waitFor(() => reads === 1)
    setup.events.disconnect()
    // The reconnect request proves the previous connection is no longer selected.
    const secondRead = Date.now() + 3000
    while (reads < 2 && Date.now() < secondRead) await Bun.sleep(10)
    expect(reads).toBe(2)
    oldRead.resolve()
    await setup.waitForFrame((frame) => frame.includes("Checking session access"))
    await tryComposer(setup)
    currentRead.resolve()
    await setup.waitForFrame((frame) => frame.includes("Reconnected wrapper") && frame.includes("Read-only"))
    await tryComposer(setup)
    expect(sessionWrites).toEqual([])
  } finally {
    oldRead.resolve()
    currentRead.resolve()
  }
})

test("a prompt waiting for model selection on the old connection does not dispatch after reconnect", async () => {
  const location = { directory, project: { id: scope.projectID, directory, canonical: directory } }
  const selecting = Promise.withResolvers<void>()
  const finishSelection = Promise.withResolvers<void>()
  const mutations: string[] = []
  let replacement = false
  await using setup = await createAppFixture({
    args: { sessionID: wrapperID },
    config: { ...config, tabs: { mode: "off" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fixture", name: "Fixture" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "draft", providerID: "fixture", name: "Draft", variants: [] }] })
      if (writes(url.pathname, request)) mutations.push(url.pathname)
      if (url.pathname === `/api/session/${wrapperID}/model`) {
        selecting.resolve()
        await finishSelection.promise
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${wrapperID}`)
        return json({
          data: {
            ...session(wrapperID, replacement ? "Replacement wrapper" : "Ordinary before reconnect", replacement),
            agent: "build",
            model: { providerID: "fixture", id: "draft" },
          },
        })
      if (url.pathname.startsWith(`/api/session/${wrapperID}/`)) return json({ data: [], cursor: {} })
    },
  })
  try {
    await setup.waitForFrame(
      (frame) => frame.includes("Draft") && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    )
    await setup.mockInput.typeText("ordinary draft in flight")
    setup.mockInput.pressEnter()
    await selecting.promise
    replacement = true
    setup.events.disconnect()
    const reconnected = Date.now() + 3000
    while (!setup.captureCharFrame().includes("Replacement wrapper") && Date.now() < reconnected) await Bun.sleep(10)
    expect(setup.captureCharFrame()).toContain("Read-only external session")
    finishSelection.resolve()
    await setup.waitForFrame((frame) => frame.includes("server connection changed"))
    await tryComposer(setup)
    expect(mutations).toEqual([`/api/session/${wrapperID}/model`])
  } finally {
    finishSelection.resolve()
  }
})
