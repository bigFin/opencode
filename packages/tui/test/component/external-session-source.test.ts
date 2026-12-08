import { expect, test } from "bun:test"
import { OpenCode, type ExperimentalExternalSessionOpenOutput } from "@opencode/client"
import { loadExternalSessionCatalog, type ExternalSessionContext } from "../../src/component/external-session-source"
import { createFetch, json } from "../fixture/tui-client"

const server = "http://fixture.invalid"
const directory = "/canonical/project/nested"
const location = { directory, projectID: "proj_selected", workspaceID: null }
const adapter = { id: "fixture", name: "Fixture CLI", exactID: true, listing: false }
const externalID = "  Mixed/Case: session-007  "
const target = { server, project: directory, harnessID: adapter.id, externalID }
const catalog = { location, data: { adapters: [adapter] } }
const opened: ExperimentalExternalSessionOpenOutput = {
  location,
  data: {
    sessionID: "ses_wrapper",
    adapterID: adapter.id,
    externalSessionID: externalID,
    readOnly: true,
    history: "unavailable",
  },
}
const catalogPath = "/api/experimental/external-session"
const openPath = `${catalogPath}/open`

function transport(
  name: string,
  reply: (url: URL) => Response | Promise<Response> = (url) => json(url.pathname === catalogPath ? catalog : opened),
) {
  const seen: { url: URL; request: Request; body: unknown }[] = []
  const fetch = createFetch(async (url, request) => {
    seen.push({ url, request, body: request.method === "POST" ? await request.json() : undefined })
    return reply(url)
  }).fetch
  const context: ExternalSessionContext = {
    server,
    directory,
    projectID: location.projectID,
    api: OpenCode.make({ baseUrl: server, headers: { "x-fixture-instance": name }, fetch }),
  }
  return { context, seen }
}

async function ready(current: () => ExternalSessionContext, signal = new AbortController().signal) {
  const result = await loadExternalSessionCatalog(current, signal)
  expect(result.type).toBe("ready")
  if (result.type !== "ready") throw new Error("Expected external session capability")
  return result.source
}

test("uses the selected SDK for both operations; the DTO has no list route and the exact ID survives transport", async () => {
  const selected = transport("selected")
  const other = transport("other")
  const signal = new AbortController().signal
  const source = await ready(() => selected.context, signal)
  expect(source.harnesses).toEqual([{ id: adapter.id, label: adapter.name, canList: false }])
  expect(source.list).toBeUndefined()
  expect(await source.open(target, signal)).toEqual({
    type: "opened",
    binding: { ...target, projectID: location.projectID, sessionID: opened.data.sessionID, history: "unavailable" },
  })
  expect(other.seen).toEqual([])
  expect(
    selected.seen.map((call) => ({
      path: call.url.pathname,
      method: call.request.method,
      query: [...call.url.searchParams],
      identity: call.request.headers.get("x-fixture-instance"),
      body: call.body,
    })),
  ).toEqual([
    {
      path: catalogPath,
      method: "GET",
      query: [["directory", directory]],
      identity: "selected",
      body: undefined,
    },
    {
      path: openPath,
      method: "POST",
      query: [["directory", directory]],
      identity: "selected",
      body: { adapterID: adapter.id, externalSessionID: externalID },
    },
  ])
})

test("refuses an explicit workspace and invalid exact IDs without dispatch; empty catalog is not an error", async () => {
  const server = transport("selected")
  const signal = new AbortController().signal
  expect(await loadExternalSessionCatalog(() => ({ ...server.context, workspaceID: "ws_forbidden" }), signal)).toEqual({
    type: "unsupported-location",
  })
  expect(server.seen).toEqual([])
  const source = await ready(() => server.context, signal)
  for (const id of ["   ", "x".repeat(4097)]) {
    expect(await source.open({ ...target, externalID: id }, signal)).toEqual({ type: "invalid-request" })
  }
  expect(await source.open({ ...target, harnessID: "not-in-catalog" }, signal)).toEqual({ type: "adapter-unavailable" })
  expect(server.seen).toHaveLength(1)
  const empty = transport("empty", () => json({ location, data: { adapters: [] } }))
  expect(await loadExternalSessionCatalog(() => empty.context, signal)).toEqual({ type: "empty" })
  const unsupported = transport("unsupported", () =>
    json(
      { _tag: "ExternalRestoreUnavailableError", reason: "unsupported-location", message: "fixture" },
      { status: 404 },
    ),
  )
  expect(await loadExternalSessionCatalog(() => unsupported.context, signal)).toEqual({ type: "unsupported-location" })
  expect(unsupported.seen.map((call) => call.url.pathname)).toEqual([catalogPath])
  const malformed = transport("malformed", () =>
    json({ location, data: { adapters: [{ ...adapter, listing: true }] } }),
  )
  expect(await loadExternalSessionCatalog(() => malformed.context, signal)).toEqual({ type: "invalid-catalog" })
})

test.each([
  [409, "ExternalRestoreRejectedError", "missing", "not-found"],
  [409, "ExternalRestoreRejectedError", "unsupported", "unsupported"],
  [409, "ExternalRestoreRejectedError", "busy", "busy"],
  [409, "ExternalRestoreRejectedError", "refused", "refused"],
  [404, "ExternalRestoreUnavailableError", "adapter-unavailable", "adapter-unavailable"],
  [404, "ExternalRestoreUnavailableError", "unsupported-location", "unsupported-location"],
  [404, "ExternalRestoreUnavailableError", "disabled", "unavailable"],
  [404, "LocationNotFoundError", undefined, "location-not-found"],
  [400, "InvalidRequestError", undefined, "invalid-request"],
  [401, "UnauthorizedError", undefined, "unauthorized"],
  [403, "ForbiddenError", undefined, "forbidden"],
  [502, "ExternalRestoreUnknownError", undefined, "unknown"],
] as const)("maps %i %s, reason %p, to %s without retry", async (status, _tag, reason, outcome) => {
  const selected = transport("selected", (url) =>
    url.pathname === catalogPath ? json(catalog) : json({ _tag, reason, message: "not used to classify" }, { status }),
  )
  const source = await ready(() => selected.context)
  expect(await source.open(target, new AbortController().signal)).toEqual({ type: outcome })
  expect(selected.seen.map((call) => call.url.pathname)).toEqual([catalogPath, openPath])
})

test.each([
  ["canonical directory differs", { ...opened, location: { ...location, directory: "/different" } }],
  ["project differs", { ...opened, location: { ...location, projectID: "proj_other" } }],
  ["workspace explicitly set", { ...opened, location: { ...location, workspaceID: "ws_other" } }],
  ["adapter differs", { ...opened, data: { ...opened.data, adapterID: "another" } }],
  ["external ID whitespace removed", { ...opened, data: { ...opened.data, externalSessionID: externalID.trim() } }],
  ["wrapper ID is blank", { ...opened, data: { ...opened.data, sessionID: " " } }],
  ["wrapper ID is not an OpenCode session ID", { ...opened, data: { ...opened.data, sessionID: "external-only" } }],
  ["wrapper is writable", { ...opened, data: { ...opened.data, readOnly: false } }],
  ["history status is missing", { ...opened, data: { ...opened.data, history: undefined } }],
] as const)("rejects a mismatched or partial open reply: %s", async (_case, reply) => {
  const selected = transport("selected", (url) => json(url.pathname === catalogPath ? catalog : reply))
  const source = await ready(() => selected.context)
  expect(await source.open(target, new AbortController().signal)).toEqual({ type: "invalid-binding" })
  expect(selected.seen).toHaveLength(2)
})

test("drops a stale catalog after project change and refuses a mismatched catalog", async () => {
  const pending = Promise.withResolvers<Response>()
  const selected = transport("selected", () => pending.promise)
  const different = transport("same URL", () => json({ ...catalog, location: { ...location, directory: "/other" } }))
  let current = selected.context
  const signal = new AbortController().signal
  const load = loadExternalSessionCatalog(() => current, signal)
  current = { ...current, projectID: "proj_other" }
  pending.resolve(json(catalog))
  expect(await load).toEqual({ type: "stale" })
  expect(await loadExternalSessionCatalog(() => different.context, signal)).toEqual({ type: "invalid-catalog" })
})

test("SDK replacement at the same URL discards an in-flight open and never replays it on the replacement", async () => {
  const pending = Promise.withResolvers<Response>()
  const dispatched = Promise.withResolvers<void>()
  const first = transport("first", (url) => {
    if (url.pathname === catalogPath) return json(catalog)
    dispatched.resolve()
    return pending.promise
  })
  const second = transport("second")
  let current = first.context
  const signal = new AbortController().signal
  const source = await ready(() => current, signal)
  const open = source.open(target, signal)
  await dispatched.promise
  current = second.context
  pending.resolve(json(opened))
  expect(await open).toEqual({ type: "stale" })
  expect(await source.open(target, signal)).toEqual({ type: "stale" })
  expect(second.seen).toEqual([])
  expect(first.seen.map((call) => call.url.pathname)).toEqual([catalogPath, openPath])
})

test("transport loss is unknown and does not retry", async () => {
  const selected = transport("selected", async (url) => {
    if (url.pathname === catalogPath) return json(catalog)
    throw new Error("fixture connection lost after dispatch")
  })
  const source = await ready(() => selected.context)
  expect(await source.open(target, new AbortController().signal)).toEqual({ type: "unknown" })
  expect(selected.seen.map((call) => call.url.pathname)).toEqual([catalogPath, openPath])
})
