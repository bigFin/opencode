/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createSignal, onMount } from "solid-js"
import type { ComponentProps } from "solid-js"
import { DialogSessionList } from "../../../src/component/dialog-session-list"
import type { ExternalSessionSource } from "../../../src/component/dialog-external-session-list"
import { ConfigProvider } from "../../../src/config"
import { ArgsProvider } from "../../../src/context/args"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { LocalProvider, useLocal } from "../../../src/context/local"
import { LocationProvider } from "../../../src/context/location"
import { PermissionProvider } from "../../../src/context/permission"
import { RouteProvider, useRoute } from "../../../src/context/route"
import { TuiAppProvider } from "../../../src/context/runtime"
import { SessionTabsProvider } from "../../../src/context/session-tabs"
import { StorageProvider, useStorage } from "../../../src/context/storage"
import { ThemeProvider, useTheme } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { createApi, createEventStream, createFetch, directory, json, type FetchHandler } from "../../fixture/tui-client"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

function session(id: string, title: string, updated: number) {
  return {
    id,
    projectID: "proj_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: updated, updated },
    title,
    location: { directory },
  }
}

async function renderSessionList(
  sessions: ReturnType<typeof session>[],
  handler?: FetchHandler,
  options: {
    current?: string
    running?: string[]
    newDesigns?: boolean
    width?: number
    external?: () => ExternalSessionSource | undefined
    externalCatalog?: true
    service?: ComponentProps<typeof ClientProvider>["service"]
  } = {},
) {
  const events = createEventStream()
  const calls = createFetch(async (url, request) => {
    const handled = await handler?.(url, request)
    if (handled) return handled
    if (url.pathname === "/api/session/active")
      return json({ data: Object.fromEntries((options.running ?? []).map((id) => [id, {}])) })
    const routed = sessions.find((session) => url.pathname === `/api/session/${session.id}`)
    if (routed && request.method === "GET") return json({ data: routed })
    if (url.pathname !== "/api/session") return undefined
    const parentID = url.searchParams.get("parentID")
    if (parentID && parentID !== "null") return json({ data: [], cursor: {} })
    return json({ data: sessions, cursor: {} })
  }, events)
  const temporary = await tmpdir()
  let storage!: ReturnType<typeof useStorage>
  let local!: ReturnType<typeof useLocal>
  let theme!: ReturnType<typeof useTheme>
  let route!: ReturnType<typeof useRoute>

  function Probe() {
    const dialog = useDialog()
    route = useRoute()
    storage = useStorage()
    local = useLocal()
    theme = useTheme()
    let before: InputRenderable | undefined
    onMount(() => {
      before?.focus()
      dialog.replace(() => <DialogSessionList external={options.external} externalCatalog={options.externalCatalog} />)
    })
    return <input ref={(input) => (before = input)} id="before-picker" />
  }

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path, home: temporary.path }}>
        <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
          <StorageProvider>
            <ArgsProvider>
              <ConfigProvider
                config={createTuiResolvedConfig({
                  tabs: { mode: "off" },
                  animations: false,
                  experimental: { "new-designs": options.newDesigns ?? false },
                })}
              >
                <Keymap.Provider>
                  <ToastProvider>
                    <RouteProvider
                      initialRoute={
                        options.current ? { type: "session", sessionID: options.current } : { type: "home" }
                      }
                    >
                      <ClientProvider api={createApi(calls.fetch)} url="http://test" service={options.service}>
                        <PermissionProvider>
                          <DataProvider directory={directory}>
                            <LocationProvider>
                              <SessionTabsProvider>
                                <ThemeProvider mode="dark" source={emptyThemeSource}>
                                  <LocalProvider>
                                    <DialogProvider>
                                      <Probe />
                                    </DialogProvider>
                                  </LocalProvider>
                                </ThemeProvider>
                              </SessionTabsProvider>
                            </LocationProvider>
                          </DataProvider>
                        </PermissionProvider>
                      </ClientProvider>
                    </RouteProvider>
                  </ToastProvider>
                </Keymap.Provider>
              </ConfigProvider>
            </ArgsProvider>
          </StorageProvider>
        </TuiAppProvider>
      </TestTuiContexts>
    ),
    { width: options.width ?? 100, height: options.external || options.externalCatalog ? 36 : 30, kittyKeyboard: true },
  )
  app.renderer.start()

  return {
    app,
    events,
    get local() {
      return local
    },
    get theme() {
      return theme
    },
    get route() {
      return route
    },
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
      await storage.flush()
      await temporary[Symbol.asyncDispose]()
    },
  }
}

test("pin toggle keeps the cursor on the toggled session", async () => {
  const now = Date.now()
  await using setup = await renderSessionList(
    ["E", "D", "C", "B", "A"].map((name, index) => session(`ses_${name}`, `session-${name}`, now - index * 1000)),
  )
  await setup.app.waitForFrame((frame) => frame.includes("session-A"))

  for (const _ of [1, 2, 3]) setup.app.mockInput.pressArrow("down")
  setup.app.mockInput.pressKey("f", { ctrl: true })
  await setup.app.waitForFrame((frame) => frame.includes("Pinned"))
  expect(setup.local.session.pinned()).toEqual(["ses_B"])

  setup.app.mockInput.pressKey("f", { ctrl: true })
  await setup.app.waitForFrame((frame) => !frame.includes("Pinned"))
  expect(setup.local.session.pinned()).toEqual([])
})

test("rename after arming delete prefills the session title", async () => {
  const renamed = Promise.withResolvers<unknown>()
  await using setup = await renderSessionList(
    [session("ses_disposable", "Disposable session", Date.now())],
    async (url, request) => {
      if (url.pathname !== "/api/session/ses_disposable" || request.method === "GET") return undefined
      renamed.resolve(await request.json())
      return json(session("ses_disposable", "Disposable session", Date.now()))
    },
  )
  await setup.app.waitForFrame((frame) => frame.includes("Disposable session"))

  setup.app.mockInput.pressKey("d", { ctrl: true })
  await setup.app.waitForFrame((frame) => frame.includes("again to confirm"))
  setup.app.mockInput.pressKey("r", { ctrl: true })
  const frame = await setup.app.waitForFrame(
    (frame) =>
      frame.includes("Rename session") && setup.app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
  )
  expect(frame).toContain("Disposable session")
  expect(frame).not.toContain("again to confirm")

  setup.app.mockInput.pressEnter()
  expect(await renamed.promise).toMatchObject({ title: "Disposable session" })
})

test("a running current session keeps the current marker color on its spinner", async () => {
  const now = Date.now()
  await using setup = await renderSessionList(
    ["C", "B", "A"].map((name, index) => session(`ses_${name}`, `session-${name}`, now - index * 1000)),
    undefined,
    { current: "ses_B", running: ["ses_A", "ses_B"], newDesigns: true },
  )
  await setup.app.waitForFrame((frame) => frame.split("\n").filter((line) => line.includes("⋯")).length === 2)
  // The cursor opens on the top row, so the current row is drawn unselected.
  await setup.app.waitForFrame((frame) =>
    frame.split("\n").some((line) => line.includes("┃") && line.includes("session-C")),
  )

  const spinner = (title: string) =>
    setup.app
      .captureSpans()
      .lines.find((line) => line.spans.some((span) => span.text.includes(title)))
      ?.spans.find((span) => span.text.includes("⋯"))
      ?.fg.toInts()
  const selected = setup.theme.surface("dialog").text.formfield.selected.toInts()
  expect(spinner("session-B")).toEqual(selected)
  expect(spinner("session-A")).not.toEqual(selected)
})

const scope = { server: "Fixture server", project: "/fixture/project" }
const longID = "provider-original-session-B"
const otherID = "provider-original-session-A"

function externalSource(overrides: Partial<ExternalSessionSource> = {}): ExternalSessionSource {
  return {
    scope,
    harnesses: [{ id: "fixture", label: "Fixture CLI", canList: true, canOpen: true }],
    list: async () => ({ sessions: [] }),
    open: async (target) => ({
      type: "opened",
      binding: { ...target, sessionID: "ses_returned_binding", history: "unavailable" },
    }),
    ...overrides,
  }
}

test("missing capability leaves the OpenCode picker and its scope shortcut unchanged", async () => {
  const searches: URL[] = []
  const external: URL[] = []
  await using setup = await renderSessionList([session("ses_native", "Native session", 1)], (url) => {
    if (url.pathname === "/api/session" && url.searchParams.get("parentID") === "null") searches.push(url)
    if (url.pathname.startsWith("/api/experimental/external-session")) external.push(url)
    return undefined
  })
  const app = setup.app
  const frame = await app.waitForFrame((frame) => frame.includes("Native session"))
  expect(frame).not.toContain("External harnesses")
  const initial = searches.at(-1)?.searchParams.get("project")
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitFor(() => searches.at(-1)?.searchParams.get("project") !== initial)
  app.mockInput.pressKey("t", { ctrl: true })
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Native session")
  expect(app.captureCharFrame()).not.toContain("External harnesses")
  expect(external).toEqual([])
})

test("tabs are keyboard-accessible, lazy and separate native scope and actions from external rows", async () => {
  const listed: Parameters<NonNullable<ExternalSessionSource["list"]>>[0][] = []
  const opened: Parameters<ExternalSessionSource["open"]>[0][] = []
  const nativeWrites: string[] = []
  const nativeLists: URL[] = []
  const pending = Promise.withResolvers<Awaited<ReturnType<ExternalSessionSource["open"]>>>()
  const source = externalSource({
    list: async (request) => {
      listed.push(request)
      return {
        sessions: [
          { id: otherID, title: "Same title" },
          { id: longID, title: "Same title", updated: "2026-12-07" },
        ],
      }
    },
    open: async (request) => {
      opened.push(request)
      return pending.promise
    },
  })
  await using setup = await renderSessionList(
    [session("ses_native", "Native session", 1)],
    (url, request) => {
      if (url.pathname === "/api/session" && url.searchParams.get("parentID") === "null") nativeLists.push(url)
      if (request.method !== "GET") nativeWrites.push(`${request.method} ${url.pathname}`)
      return undefined
    },
    { external: () => source },
  )
  const app = setup.app
  const native = await app.waitForFrame((frame) => frame.includes("Native session"))
  expect(native).toContain("External harnesses")
  expect(listed).toEqual([])
  const initial = nativeLists.at(-1)?.searchParams.get("project")
  app.mockInput.pressKey("a", { ctrl: true })
  await app.waitFor(() => nativeLists.at(-1)?.searchParams.get("project") !== initial)
  const scopeAfterToggle = nativeLists.at(-1)?.searchParams.get("project")
  const nativeCount = nativeLists.length
  app.mockInput.pressKey("t", { ctrl: true })
  const harness = await app.waitForFrame((frame) => frame.includes("Choose a harness"))
  expect(harness).toContain("Server: Fixture server")
  expect(harness).toContain("This project: /fixture/project")
  app.mockInput.pressEnter()
  const external = await app.waitForFrame((frame) => frame.includes("2026-12-07"))
  expect(external.match(/Same title/g)).toHaveLength(2)
  const rows = external.split("\n").filter((line) => line.includes("Same title"))
  expect(rows[0]).toContain("…#1")
  expect(rows[1]).toContain("…#2")
  expect(listed).toEqual([{ ...scope, harnessID: "fixture", cursor: undefined }])
  app.mockInput.pressKey("r", { ctrl: true })
  app.mockInput.pressKey("d", { ctrl: true })
  app.mockInput.pressKey("d", { ctrl: true })
  app.mockInput.pressKey("f", { ctrl: true })
  app.mockInput.pressKey("a", { ctrl: true })
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  const review = await app.waitForFrame((frame) => frame.includes(longID))
  expect(review).toContain("Open existing session")
  expect(review).not.toContain("Rename session")
  expect(opened).toEqual([])
  expect(nativeWrites).toEqual([])
  expect(nativeLists).toHaveLength(nativeCount)
  app.mockInput.pressEnter()
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Opening existing session"))
  expect(opened).toEqual([{ ...scope, harnessID: "fixture", externalID: longID }])
  pending.resolve({
    type: "opened",
    binding: { ...opened[0], sessionID: "ses_returned_binding", history: "unavailable" },
  })
  const verified = await app.waitForFrame((frame) => frame.includes("ses_returned_binding"))
  expect(verified).toContain("Earlier messages aren’t shown")
  expect(setup.route.data.type).toBe("home")
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Native session"))
  expect(nativeLists.at(-1)?.searchParams.get("project")).toBe(scopeAfterToggle)
  app.mockInput.pressEscape()
  await app.waitFor(() => app.renderer.currentFocusedRenderable?.id === "before-picker")
})

test("narrow picker retains exact manual ID on refusal and rejects a mismatched binding", async () => {
  const id = "External/Case Sensitive:007"
  const requests: Parameters<ExternalSessionSource["open"]>[0][] = []
  const source = externalSource({
    harnesses: [{ id: "manual", label: "Manual CLI", canList: false, canOpen: true }],
    list: async () => {
      throw new Error("must not list")
    },
    open: async (target) => {
      requests.push(target)
      if (requests.length === 1) return { type: "busy" }
      if (requests.length === 3) throw new Error("response lost")
      return {
        type: "opened",
        binding: { ...target, project: "/other", sessionID: "ses_wrong", history: "available" },
      }
    },
  })
  await using setup = await renderSessionList([], undefined, { width: 44, newDesigns: true, external: () => source })
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Manual CLI"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Enter session ID"))
  app.mockInput.pressKey("e", { ctrl: true })
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable &&
      app.captureCharFrame().includes("Review exact ID"),
  )
  app.mockInput.pressEnter()
  expect(requests).toEqual([])
  await app.mockInput.typeText(id)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Open existing session"))
  expect(requests).toEqual([])
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("still open"))
  app.mockInput.pressKey("b", { ctrl: true })
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable &&
      app.captureCharFrame().includes("Review exact ID"),
  )
  app.mockInput.pressEnter()
  app.mockInput.pressEnter()
  const refused = await app.waitForFrame((frame) => frame.includes("different or"))
  expect(refused).not.toContain("ses_wrong")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("verify the restore outcome"))
  expect(requests).toEqual(Array.from({ length: 3 }, () => ({ ...scope, harnessID: "manual", externalID: id })))
  app.mockInput.pressEscape()
  await app.waitFor(() => app.renderer.currentFocusedRenderable?.id === "before-picker")
})

test("list failure can refresh; pagination preserves the identified row across a reorder", async () => {
  const requests: (string | undefined)[] = []
  const source = externalSource({
    list: async ({ cursor }) => {
      requests.push(cursor)
      if (requests.length === 1) throw new Error("temporary failure")
      if (cursor) return { sessions: [{ id: "more-entry", title: "Next page" }] }
      const ids = requests.length === 2 ? [otherID, longID] : [longID, otherID]
      return { sessions: ids.map((id) => ({ id, title: id === longID ? "Selected row" : "First row" })), next: "more" }
    },
  })
  await using setup = await renderSessionList([], undefined, { external: () => source })
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Choose a harness"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Could not list sessions"))
  app.mockInput.pressKey("g", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Selected row"))
  app.mockInput.pressKey("o", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Next page"))
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText("provider")
  await app.waitForFrame((frame) => frame.includes("First row") && !frame.includes("Next page"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressKey("g", { ctrl: true })
  await app.waitForFrame((frame) => frame.indexOf("Selected row") < frame.indexOf("First row"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes(longID))
  expect(requests).toEqual([undefined, undefined, "more", undefined])
})

test("a response from the previous server is ignored after switching capability", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ExternalSessionSource["open"]>>>()
  const started = Promise.withResolvers<{ signal: AbortSignal; target: Parameters<ExternalSessionSource["open"]>[0] }>()
  const source = externalSource({
    list: async () => ({ sessions: [{ id: longID, title: "Old server session" }] }),
    open: async (target, signal) => {
      started.resolve({ signal, target })
      return pending.promise
    },
  })
  const newScope = { ...scope, server: "New server" }
  const newRequests: Parameters<ExternalSessionSource["open"]>[0][] = []
  const nextSource = externalSource({
    scope: newScope,
    list: async () => ({ sessions: [{ id: longID, title: "New server session" }] }),
    open: async (target) => {
      newRequests.push(target)
      return { type: "opened", binding: { ...target, sessionID: "ses_new", history: "available" } }
    },
  })
  const [capability, setCapability] = createSignal(source)
  await using setup = await renderSessionList([session("ses_native", "Native session", 1)], undefined, {
    external: capability,
  })
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("Native session"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Choose a harness"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Old server session"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Open existing session"))
  app.mockInput.pressEnter()
  const { signal, target } = await started.promise
  setCapability(nextSource)
  expect(signal.aborted).toBe(true)
  const frame = await app.waitForFrame((frame) => frame.includes("Native session"))
  expect(frame).not.toContain("Opening existing session")
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("New server"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("New server session"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes(longID))
  pending.resolve({ type: "opened", binding: { ...target, sessionID: "ses_stale", history: "available" } })
  await pending.promise
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("ses_stale")
  app.mockInput.pressEscape()
  await app.waitFor(() => app.renderer.currentFocusedRenderable?.id === "before-picker")
  expect(newRequests).toEqual([])
  expect(setup.route.data.type).toBe("home")
})

const sdkCatalogPath = "/api/experimental/external-session"
const sdkOpenPath = `${sdkCatalogPath}/open`
const sdkListPath = `${sdkCatalogPath}/list`
const sdkScope = { directory, projectID: "proj_test", workspaceID: null }
const sdkExactID = "  External/Case Sensitive:007  "

function sdkCatalog(name: string, location = sdkScope, listing = false, exactID = true) {
  return json({ location, data: { adapters: [{ id: "sdk-fixture", name, exactID, listing }] } })
}

const sdkPage = (sessions: { externalSessionID: string; title?: string }[], nextCursor?: string, location = sdkScope) =>
  json({ location, data: { adapterID: "sdk-fixture", sessions, nextCursor } })

function sdkBinding(id: string, location = sdkScope) {
  return {
    location,
    data: {
      sessionID: id,
      adapterID: "sdk-fixture",
      externalSessionID: sdkExactID,
      readOnly: true,
      history: "unavailable",
    },
  }
}

async function reviewSDKSession(app: Awaited<ReturnType<typeof renderSessionList>>["app"], harness: string) {
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes(harness))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("This harness does not list sessions"))
  app.mockInput.pressKey("e", { ctrl: true })
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable &&
      app.captureCharFrame().includes("Review exact ID"),
  )
  await app.mockInput.typeText(sdkExactID)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Open existing session"))
}

test("SDK preflight preserves native focus and the manual picker handles typed refusals without navigation or retry", async () => {
  const pendingCatalog = Promise.withResolvers<Response>()
  const catalogStarted = Promise.withResolvers<void>()
  const location = { ...sdkScope, directory: "/canonical/selected/worktree/subdir" }
  const traffic: { path: string; query: string[][]; body: unknown }[] = []
  const errors = ["unsupported", "missing", "busy"]
  const phases = [
    "cannot restore this session",
    "exact session ID was not found",
    "still open in its original harness",
    "different or incomplete binding",
    "verify the restore outcome",
    "Verified OpenCode session: ses_sdk_wrapper",
  ]
  await using setup = await renderSessionList(
    [session("ses_native", "Native session", 1)],
    async (url, request) => {
      if (url.pathname === "/api/location") {
        return json({
          directory: location.directory,
          project: { id: location.projectID, directory: "/selected/worktree", canonical: "/canonical/main" },
        })
      }
      if (!url.pathname.startsWith(sdkCatalogPath)) return undefined
      traffic.push({
        path: url.pathname,
        query: [...url.searchParams],
        body: request.method === "POST" ? await request.json() : undefined,
      })
      if (url.pathname === sdkCatalogPath) {
        catalogStarted.resolve()
        return pendingCatalog.promise
      }
      const error = errors.shift()
      if (error)
        return json({ _tag: "ExternalRestoreRejectedError", reason: error, message: "fixture" }, { status: 409 })
      if (traffic.length === 5) return json({ location, data: { sessionID: "ses_partial" } })
      if (traffic.length === 6)
        return json({ _tag: "ExternalRestoreUnknownError", message: "fixture" }, { status: 502 })
      return json(sdkBinding("ses_sdk_wrapper", location))
    },
    { externalCatalog: true },
  )
  const app = setup.app
  await catalogStarted.promise
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  const nativeSearch = app.renderer.currentFocusedRenderable
  await app.mockInput.typeText("Native")
  expect(app.captureCharFrame()).not.toContain("External harnesses")
  pendingCatalog.resolve(sdkCatalog("SDK Fixture CLI", location))
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  expect(app.renderer.currentFocusedRenderable).toBe(nativeSearch)
  expect(nativeSearch).toHaveProperty("value", "Native")
  expect(traffic).toHaveLength(1)

  await reviewSDKSession(app, "SDK Fixture CLI")
  expect(traffic).toHaveLength(1)
  for (const [index, phase] of phases.entries()) {
    app.mockInput.pressEnter()
    const frame = await app.waitForFrame((frame) => frame.includes(phase))
    expect(frame).not.toContain("ses_partial")
    expect(traffic).toHaveLength(index + 2)
    expect(setup.route.data.type).toBe("home")
  }
  expect(app.captureCharFrame()).toContain("Earlier messages aren’t shown")
  expect(traffic[0]).toEqual({ path: sdkCatalogPath, query: [["directory", location.directory]], body: undefined })
  expect(traffic.slice(1)).toEqual(
    phases.map(() => ({
      path: sdkOpenPath,
      query: [["directory", location.directory]],
      body: { adapterID: "sdk-fixture", externalSessionID: sdkExactID },
    })),
  )
})

test("SDK catalog without eligible adapters keeps the staged external tab hidden", async () => {
  const requested = Promise.withResolvers<void>()
  await using setup = await renderSessionList(
    [session("ses_native", "Native session", 1)],
    (url) => {
      if (url.pathname !== sdkCatalogPath) return undefined
      requested.resolve()
      return json({ location: sdkScope, data: { adapters: [] } })
    },
    { externalCatalog: true },
  )
  await requested.promise
  const frame = await setup.app.waitForFrame((frame) => frame.includes("Native session"))
  expect(frame).not.toContain("External harnesses")
  setup.app.mockInput.pressKey("t", { ctrl: true })
  await setup.app.renderOnce()
  expect(setup.app.captureCharFrame()).not.toContain("Choose a harness")
})

test.each([100, 44])("browse-only Codex stays visible beside manual-only Antigravity at width %i", async (width) => {
  const traffic: { path: string; method: string; body?: unknown }[] = []
  const cursor = "  fixture Next/#  "
  const record = { externalSessionID: "  Exact/Fixture:007  ", title: "Codex first" }
  const manualID = "  Fixture/Exact:002  "
  await using setup = await renderSessionList(
    [],
    async (url, request) => {
      if (!url.pathname.startsWith(sdkCatalogPath)) return
      expect([...url.searchParams]).toEqual([["directory", directory]])
      const body = request.method === "POST" ? await request.json() : undefined
      traffic.push({ path: url.pathname, method: request.method, body })
      if (url.pathname === sdkCatalogPath)
        return json({
          location: sdkScope,
          data: {
            adapters: [
              { id: "codex-acp", name: "Codex ACP", exactID: false, listing: true },
              { id: "antigravity", name: "Antigravity", exactID: true, listing: false },
            ],
          },
        })
      if (url.pathname === sdkListPath)
        return json({
          location: sdkScope,
          data: {
            adapterID: "codex-acp",
            sessions: body?.cursor
              ? [{ ...record, externalSessionID: "follow-up", title: "Codex follow-up" }]
              : [record],
            nextCursor: body?.cursor ? undefined : cursor,
          },
        })
      if (url.pathname === sdkOpenPath)
        return json({
          location: sdkScope,
          data: {
            sessionID: "ses_manual_wrapper",
            adapterID: "antigravity",
            externalSessionID: manualID,
            readOnly: true,
            history: "unavailable",
          },
        })
    },
    { externalCatalog: true, width },
  )
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  const chooser = await app.waitForFrame((frame) => frame.includes("Codex ACP") && frame.includes("Antigravity"))
  expect(chooser).toContain("Choose a harness")
  app.mockInput.pressEnter()
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable &&
      app.captureCharFrame().includes("Codex first"),
  )
  app.mockInput.pressKey("e", { ctrl: true })
  app.mockInput.pressEnter()
  await app.renderOnce()
  const browse = app.captureCharFrame()
  expect(browse).toContain("New restores are unavailable")
  expect(browse).not.toContain("Enter session ID")
  expect(browse).not.toContain("Open existing session")
  expect(browse).toContain("Codex first")
  await app.mockInput.typeText("follow-up")
  await app.waitForFrame((frame) => frame.includes("No matching sessions"))
  app.mockInput.pressKey("o", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Codex follow-up"))
  app.mockInput.pressEnter()
  app.mockInput.pressKey("g", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("No matching sessions"))
  expect(traffic.map((item) => item.path)).toEqual([
    sdkCatalogPath,
    sdkListPath,
    sdkListPath,
    sdkCatalogPath,
    sdkListPath,
  ])
  app.mockInput.pressKey("b", { ctrl: true })
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable &&
      app.captureCharFrame().includes("Choose a harness"),
  )
  await app.mockInput.typeText("Antigravity")
  await app.waitForFrame((frame) => frame.includes("Antigravity") && !frame.includes("Codex ACP"))
  app.mockInput.pressEnter()
  const manual = await app.waitForFrame((frame) => frame.includes("does not list"))
  expect(manual).toContain("Enter session ID")
  expect(manual).not.toContain("New restores are unavailable")
  app.mockInput.pressKey("e", { ctrl: true })
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable &&
      app.captureCharFrame().includes("Review exact ID"),
  )
  await app.mockInput.typeText(manualID)
  app.mockInput.pressEnter()
  const review = await app.waitForFrame((frame) => frame.includes("Open existing session"))
  expect(review).toContain(manualID.trim())
  expect(traffic.some((record) => record.path === sdkOpenPath)).toBe(false)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Verified OpenCode session"))
  expect(traffic.filter((record) => record.method === "POST")).toEqual([
    { path: sdkListPath, method: "POST", body: { adapterID: "codex-acp" } },
    { path: sdkListPath, method: "POST", body: { adapterID: "codex-acp", cursor } },
    { path: sdkListPath, method: "POST", body: { adapterID: "codex-acp" } },
    { path: sdkOpenPath, method: "POST", body: { adapterID: "antigravity", externalSessionID: manualID } },
  ])
})

test("refresh removes manual entry and row review when exact-ID restore is revoked", async () => {
  let catalogs = 0
  let opens = 0
  await using setup = await renderSessionList(
    [],
    (url) => {
      if (url.pathname === sdkCatalogPath) return sdkCatalog("SDK Listing CLI", sdkScope, true, ++catalogs === 1)
      if (url.pathname === sdkListPath) return sdkPage([{ externalSessionID: sdkExactID, title: "Listed session" }])
      if (url.pathname === sdkOpenPath) {
        opens++
        return json(sdkBinding("ses_unexpected"))
      }
    },
    { externalCatalog: true },
  )
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Choose a harness"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Listed session") && frame.includes("Enter session ID"))
  app.mockInput.pressKey("g", { ctrl: true })
  const revoked = await app.waitForFrame(
    (frame) => frame.includes("Listed session") && frame.includes("New restores are unavailable"),
  )
  expect(revoked).not.toContain("Enter session ID")
  app.mockInput.pressKey("e", { ctrl: true })
  app.mockInput.pressEnter()
  await app.renderOnce()
  expect(app.captureCharFrame()).not.toContain("Open existing session")
  expect(opens).toBe(0)
})

test.each([100, 44])("SDK listing distinguishes colliding same-title IDs across pages at width %i", async (width) => {
  const traffic: { path: string; body: unknown }[] = []
  let pages = 0
  // Both IDs previously rendered as "  acp-se…D123  ".
  const first = { externalSessionID: "  acp-sess+A/hidden-END123  ", title: "Same title" }
  const second = { externalSessionID: "  acp-sess+B/hidden-END123  ", title: "Same title" }
  const cursor = "  Opaque/Case#+  "
  const unwrapped = (frame: string) =>
    frame
      .split("\n")
      .map((line) => line.trim())
      .join("")
  await using setup = await renderSessionList(
    [],
    async (url, request) => {
      if (!url.pathname.startsWith(sdkCatalogPath)) return
      expect(url.searchParams.get("directory")).toBe(directory)
      traffic.push({ path: url.pathname, body: request.method === "POST" ? await request.json() : undefined })
      if (url.pathname === sdkCatalogPath) return sdkCatalog("SDK Listing CLI", sdkScope, true)
      if (url.pathname === sdkOpenPath) {
        const binding = sdkBinding("ses_listed_wrapper")
        return json({ ...binding, data: { ...binding.data, externalSessionID: second.externalSessionID } })
      }
      if (url.pathname === sdkListPath) {
        pages++
        if (pages <= 2) return sdkPage([first], cursor)
        if (pages === 3) return sdkPage([first, second], "another")
        return sdkPage([second], cursor)
      }
    },
    { externalCatalog: true, width },
  )
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Choose a harness"))
  expect(traffic.map((r) => r.path)).toEqual([sdkCatalogPath])
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Same title"))
  app.mockInput.pressKey("g", { ctrl: true })
  await app.waitFor(() => pages === 2)
  await app.waitForFrame((frame) => frame.includes("Same title") && !frame.includes("Loading sessions"))
  app.mockInput.pressKey("o", { ctrl: true })
  const frame = await app.waitForFrame((frame) => frame.match(/Same title/g)?.length === 2)
  const rows = frame.split("\n").filter((line) => line.includes("Same title"))
  expect(rows[0]).toContain("acp-sess+A…")
  expect(rows[1]).toContain("acp-sess+B…")
  expect(frame).toContain("This project:")
  app.mockInput.pressKey("o", { ctrl: true })
  await app.waitFor(() => pages === 4)
  await app.waitForFrame((frame) => !frame.includes("load more"))
  app.mockInput.pressKey("o", { ctrl: true })
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("External ID:") && frame.includes("acp-sess+A/hidden"))
  app.mockInput.pressKey("b", { ctrl: true })
  await app.waitFor(
    () =>
      app.renderer.currentFocusedRenderable instanceof InputRenderable && app.captureCharFrame().includes("Same title"),
  )
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  const review = await app.waitForFrame(
    (frame) => frame.includes("External ID:") && frame.includes("acp-sess+B/hidden"),
  )
  expect(unwrapped(review)).toContain(second.externalSessionID.trim())
  expect(traffic.map((r) => r.path)).toEqual([
    sdkCatalogPath,
    sdkListPath,
    sdkCatalogPath,
    sdkListPath,
    sdkListPath,
    sdkListPath,
  ])
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => unwrapped(frame).includes("ses_listed_wrapper"))
  expect(traffic.filter((r) => r.path !== sdkCatalogPath)).toEqual([
    { path: sdkListPath, body: { adapterID: "sdk-fixture" } },
    { path: sdkListPath, body: { adapterID: "sdk-fixture" } },
    { path: sdkListPath, body: { adapterID: "sdk-fixture", cursor } },
    { path: sdkListPath, body: { adapterID: "sdk-fixture", cursor: "another" } },
    { path: sdkOpenPath, body: { adapterID: "sdk-fixture", externalSessionID: second.externalSessionID } },
  ])
})

test.each(["not-found", "wrong-location", "lost-capability"])(
  "SDK listing failure leaves exact-ID entry available: %s",
  async (mode) => {
    let catalogs = 0
    let pages = 0
    let opens = 0
    await using setup = await renderSessionList(
      [],
      (url) => {
        if (url.pathname === sdkCatalogPath)
          return sdkCatalog("SDK Listing CLI", sdkScope, ++catalogs === 1 || mode !== "lost-capability")
        if (url.pathname === sdkOpenPath) {
          opens++
          return json(sdkBinding("ses_manual"))
        }
        if (url.pathname === sdkListPath) {
          pages++
          if (mode === "lost-capability") return sdkPage([{ externalSessionID: "first", title: "Earlier row" }])
          if (mode === "wrong-location")
            return sdkPage([{ externalSessionID: "other", title: "Cross-directory row" }], undefined, {
              ...sdkScope,
              directory: "/other",
            })
          return json(
            { _tag: "ExternalListUnavailableError", reason: "location-not-ready", message: "fixture" },
            { status: 404 },
          )
        }
      },
      { externalCatalog: true },
    )
    const app = setup.app
    await app.waitForFrame((frame) => frame.includes("External harnesses"))
    app.mockInput.pressKey("t", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes("Choose a harness"))
    app.mockInput.pressEnter()
    if (mode === "lost-capability") {
      await app.waitForFrame((frame) => frame.includes("Earlier row"))
      app.mockInput.pressKey("g", { ctrl: true })
    }
    const frame = await app.waitForFrame((frame) => frame.includes("Could not list sessions"))
    expect(frame).not.toContain("Cross-directory row")
    expect(frame).not.toContain("Earlier row")
    expect([pages, opens]).toEqual([1, 0])
    app.mockInput.pressKey("e", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes("Review exact ID"))
    await app.mockInput.typeText(sdkExactID)
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("Open existing session"))
    expect(opens).toBe(0)
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("ses_manual"))
    expect(opens).toBe(1)
  },
)

test("a held list reply cannot show rows after reconnect at the same server URL", async () => {
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<AbortSignal>()
  const next = createFetch((url) => {
    if (url.pathname === sdkCatalogPath) return sdkCatalog("Replacement CLI")
    if (url.pathname === sdkListPath || url.pathname === sdkOpenPath) throw new Error("unexpected replay")
  }, createEventStream())
  await using setup = await renderSessionList(
    [],
    (url, request) => {
      if (url.pathname === sdkCatalogPath) return sdkCatalog("Old CLI", sdkScope, true)
      if (url.pathname === sdkListPath) {
        started.resolve(request.signal)
        return pending.promise
      }
    },
    {
      externalCatalog: true,
      service: { reconnect: async () => ({ api: createApi(next.fetch), url: "http://test" }), restart: async () => {} },
    },
  )
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Choose a harness"))
  app.mockInput.pressEnter()
  const signal = await started.promise
  setup.events.disconnect()
  await app.waitFor(() => signal.aborted)
  pending.resolve(sdkPage([{ externalSessionID: "stale", title: "Stale listing row" }]))
  await app.waitForFrame((frame) => frame.includes("Sessions") && frame.includes("External harnesses"))
  app.mockInput.pressKey("t", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Replacement CLI"))
  app.mockInput.pressEnter()
  const frame = await app.waitForFrame((frame) => frame.includes("does not list sessions"))
  expect(frame).not.toContain("Stale listing row")
})

test("SDK reconnect at the same URL aborts a stale open without navigating or replaying it on the next server", async () => {
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<AbortSignal>()
  const secondCatalog = Promise.withResolvers<void>()
  let opensOnSecond = 0
  const nextEvents = createEventStream()
  const next = createFetch((url) => {
    if (url.pathname === sdkCatalogPath) {
      secondCatalog.resolve()
      return sdkCatalog("Second CLI")
    }
    if (url.pathname === sdkOpenPath) {
      opensOnSecond++
      return json(sdkBinding("ses_second"))
    }
  }, nextEvents)
  await using setup = await renderSessionList(
    [],
    (url, request) => {
      if (url.pathname === sdkCatalogPath) return sdkCatalog("First CLI")
      if (url.pathname === sdkOpenPath) {
        started.resolve(request.signal)
        return pending.promise
      }
    },
    {
      externalCatalog: true,
      service: { reconnect: async () => ({ api: createApi(next.fetch), url: "http://test" }), restart: async () => {} },
    },
  )
  const app = setup.app
  await app.waitForFrame((frame) => frame.includes("External harnesses"))
  await reviewSDKSession(app, "First CLI")
  app.mockInput.pressEnter()
  const signal = await started.promise
  setup.events.disconnect()
  await secondCatalog.promise
  await app.waitFor(() => signal.aborted)
  pending.resolve(json(sdkBinding("ses_stale")))
  await app.waitForFrame((frame) => frame.includes("Sessions") && frame.includes("External harnesses"))
  expect(app.captureCharFrame()).not.toContain("ses_stale")
  expect(opensOnSecond).toBe(0)
  expect(setup.route.data.type).toBe("home")
  await reviewSDKSession(app, "Second CLI")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("ses_second"))
  expect(opensOnSecond).toBe(1)
  expect(setup.route.data.type).toBe("home")
})
