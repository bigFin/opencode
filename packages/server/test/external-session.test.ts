import { expect } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { Provider } from "@opencode/core/provider"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { connect } from "@opencode/core/session/acp/connection"
import { creationMarker } from "@opencode/core/session/acp/read-only"
import { RestoreRejection } from "@opencode/core/session/acp/restore-rejection"
import { unmappedTools } from "@opencode/core/session/acp/tool"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Session } from "@opencode/schema/session"
import { Context, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const endpoint = "/api/experimental/external-session"
const fixtureCommand = [
  process.execPath,
  path.join(import.meta.dir, "fixture", "acp-external-restore-agent.ts"),
] as const
const exact = "Fixture:Exact/001 "
const auth = `Basic ${btoa("opencode:fixture-restore-password")}`
const fixture: AcpBackend.Descriptor = {
  id: "restore-fixture",
  name: "Restore fixture",
  providerID: Provider.ID.make("restore-fixture"),
  command: fixtureCommand,
  connect,
  async connectExisting(cwd, client, signal, sessionId) {
    try {
      return await connect(fixtureCommand, cwd, client, signal, { sessionId, exact: true })
    } catch (error) {
      // These codes belong to this test peer. Production adapters must
      // establish their own evidence; in particular -32603 means nothing here.
      const cause = error instanceof Error ? error.cause : undefined
      switch (cause instanceof Error && "code" in cause ? cause.code : undefined) {
        case -32041:
          throw new RestoreRejection("busy", "fixture")
        case -32042:
          throw new RestoreRejection("refused", "fixture")
        case -32043:
          throw new RestoreRejection("missing", "fixture")
        default:
          throw error
      }
    }
  },
  loadTools: async () => unmappedTools,
  resolve: () => undefined,
}

it.live("serves only scoped opt-in restore, preserves typed failures, and creates read-only exact bindings", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const one = path.join(tmp.path, "one")
    const two = path.join(tmp.path, "two")
    const off = path.join(tmp.path, "off")
    const absent = path.join(tmp.path, "absent")
    const gated = path.join(tmp.path, "gated")
    const unsupported = path.join(tmp.path, "unsupported")
    const configure = (directory: string, opts: { enabled?: boolean; provider?: AcpBackend.Descriptor }) =>
      Effect.promise(async () => {
        await mkdir(directory)
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({
            experimental: { all_flags: true, external_session_restore: opts.enabled },
            providers: opts.provider ? { [opts.provider.providerID]: { package: "", models: { fixed: {} } } } : {},
          }),
        )
      })
    const qualifiedButDisabled = {
      ...fixture,
      id: "gated",
      providerID: Provider.ID.make("gated"),
      flag: "todo" as const,
    }
    yield* configure(one, { enabled: true, provider: fixture })
    yield* configure(two, { enabled: true, provider: fixture })
    yield* configure(off, { provider: fixture })
    yield* configure(absent, { enabled: true })
    yield* configure(gated, { enabled: true, provider: qualifiedButDisabled })
    yield* configure(unsupported, { enabled: true, provider: fixture })
    yield* Effect.promise(() => Bun.write(path.join(unsupported, ".restore-no-capability"), ""))
    const server = yield* serveRoutes(
      {
        password: "fixture-restore-password",
        app: { channel: "local" },
        database: { path: ":memory:" },
        config: { directory: tmp.path, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      [AcpBackend.node.replace(AcpBackend.layer([...AcpBackend.builtins, fixture, qualifiedButDisabled]))],
    )
    // Provider registrations activate in the background, as for the regular provider catalog.
    for (const directory of [one, two, gated, unsupported]) yield* server.pluginsLoaded(directory)
    const call = (route: string, query?: Record<string, string>, payload?: unknown, headers?: HeadersInit) =>
      Effect.promise(async () => {
        const url = new URL(route, "http://opencode.local")
        for (const [key, value] of Object.entries(query ?? {})) url.searchParams.append(key, value)
        const requestHeaders = new Headers({ authorization: auth, host: "opencode.local" })
        for (const [key, value] of new Headers(headers)) requestHeaders.set(key, value)
        if (payload !== undefined) requestHeaders.set("content-type", "application/json")
        const response = await server.fetch(url, {
          method: payload === undefined ? "GET" : "POST",
          headers: requestHeaders,
          body: payload === undefined ? undefined : JSON.stringify(payload),
        })
        return { status: response.status, body: await response.json() }
      })
    const payload = { adapterID: fixture.id, externalSessionID: exact }
    const wire = (directory: string) =>
      Effect.promise(async () => {
        const file = Bun.file(path.join(directory, "restore-wire.ndjson"))
        if (!(await file.exists())) return []
        return (await file.text())
          .trimEnd()
          .split("\n")
          .map((line): { method: string; params?: unknown } => JSON.parse(line))
      })

    expect(yield* call(endpoint, { directory: one }, undefined, { authorization: "" })).toMatchObject({ status: 401 })
    expect(yield* call(endpoint, undefined, undefined, { "x-opencode-directory": one })).toMatchObject({ status: 400 })
    expect(yield* call(`${endpoint}/open`, { directory: "relative" }, payload)).toMatchObject({ status: 400 })
    expect(yield* call(endpoint, { directory: path.join(tmp.path, "does-not-exist") })).toMatchObject({
      status: 404,
      body: { _tag: "LocationNotFoundError" },
    })
    expect(yield* call(`${endpoint}/open`, { directory: one, workspaceID: "wrk_fixture" }, payload)).toMatchObject({
      status: 404,
      body: { reason: "unsupported-location" },
    })
    expect(
      yield* call(`${endpoint}/open`, { directory: one }, payload, { origin: "https://untrusted.invalid" }),
    ).toMatchObject({ status: 403 })
    expect(yield* call(endpoint, { directory: one }, undefined, { origin: "http://opencode.local" })).toMatchObject({
      status: 200,
    })
    expect(
      yield* call(`${endpoint}/open?directory=${encodeURIComponent(two)}`, { directory: one }, payload),
    ).toMatchObject({ status: 400 })
    expect(
      yield* call(`${endpoint}/open`, { directory: one, "location[workspaceID]": "wrk_fixture" }, payload),
    ).toMatchObject({ status: 400 })
    for (const directory of [off, absent, gated])
      expect(yield* call(endpoint, { directory })).toMatchObject({ status: 200, body: { data: { adapters: [] } } })
    expect(yield* call(`${endpoint}/open`, { directory: off }, payload)).toMatchObject({
      status: 404,
      body: { reason: "disabled" },
    })
    expect(yield* call(`${endpoint}/open`, { directory: absent }, payload)).toMatchObject({
      status: 404,
      body: { reason: "adapter-unavailable" },
    })
    expect(
      yield* call(`${endpoint}/open`, { directory: one }, { ...payload, adapterID: Provider.ID.antigravity }),
    ).toMatchObject({ status: 404, body: { reason: "adapter-unavailable" } })
    for (const malformed of [
      { ...payload, externalSessionID: " \t" },
      { ...payload, cwd: two, model: "other", command: ["not allowed"], credentials: "not allowed" },
    ])
      expect(yield* call(`${endpoint}/open`, { directory: one }, malformed)).toMatchObject({ status: 400 })

    const fetch: typeof globalThis.fetch = Object.assign(
      (url: URL | RequestInfo, init?: RequestInit) => server.fetch(String(url), init),
      { preconnect: () => {} },
    )
    const client = OpenCode.make({ baseUrl: "http://opencode.local", fetch, headers: { authorization: auth } })
    const catalog = yield* Effect.promise(() => client.experimental.externalSession.catalog({ directory: one }))
    expect(catalog.location).toMatchObject({ directory: one, workspaceID: null })
    expect(catalog.data.adapters).toEqual([{ id: fixture.id, name: fixture.name, exactID: true, listing: false }])
    for (const directory of [one, two, off, absent, gated, unsupported]) expect(yield* wire(directory)).toEqual([])

    const open = (directory: string) =>
      Effect.promise(() =>
        client.experimental.externalSession.open(
          { directory, ...payload },
          { headers: { "x-opencode-directory": one } },
        ),
      )
    const opened = yield* open(one)
    expect(opened.location).toEqual(catalog.location)
    expect(opened.data).toEqual({
      sessionID: expect.stringMatching(/^ses_/),
      adapterID: fixture.id,
      externalSessionID: exact,
      readOnly: true,
      history: "unavailable",
    })
    expect(opened.data.sessionID).not.toBe(exact)
    expect(yield* open(one)).toEqual(opened)
    const second = yield* open(two)
    expect(second.location.directory).toBe(two)
    expect(second.data.sessionID).not.toBe(opened.data.sessionID)
    expect(yield* wire(two)).toEqual([
      expect.objectContaining({ method: "initialize" }),
      expect.objectContaining({ method: "session/resume", params: { cwd: two, sessionId: exact, mcpServers: [] } }),
    ])
    for (const [id, status, reason] of [
      [exact.trim(), 409, "missing"],
      ["busy", 409, "busy"],
      ["refused", 409, "refused"],
      ["unknown", 502, undefined],
    ] as const) {
      const rejected = yield* call(`${endpoint}/open`, { directory: one }, { ...payload, externalSessionID: id })
      expect(rejected.status).toBe(status)
      if (reason) expect(rejected.body).toMatchObject({ _tag: "ExternalRestoreRejectedError", reason })
      else
        expect(rejected.body).toEqual({
          _tag: "ExternalRestoreUnknownError",
          message: "The server could not confirm the restore. No prompt was sent.",
        })
    }
    expect(yield* call(`${endpoint}/open`, { directory: unsupported }, payload)).toMatchObject({
      status: 409,
      body: { _tag: "ExternalRestoreRejectedError", reason: "unsupported" },
    })
    expect((yield* wire(unsupported)).map((request) => request.method)).toEqual(["initialize"])
    const firstWire = yield* wire(one)
    expect(firstWire.map((request) => request.method)).toEqual(
      Array.from({ length: 5 }, () => ["initialize", "session/resume"]).flat(),
    )
    expect(firstWire.filter((request) => request.method === "session/resume").map((request) => request.params)).toEqual(
      [exact, exact.trim(), "busy", "refused", "unknown"].map((sessionId) => ({
        cwd: one,
        sessionId,
        mcpServers: [],
      })),
    )
    for (const directory of [off, absent, gated]) expect(yield* wire(directory)).toEqual([])
    expect(yield* call(`/api/session/${opened.data.sessionID}`)).toMatchObject({
      status: 200,
      body: { data: { id: opened.data.sessionID } },
    })
    expect(
      yield* call(`/api/session/${opened.data.sessionID}/prompt`, undefined, { text: "must not send" }),
    ).toMatchObject({ status: 409 })
    const db = Context.get(server.context, Database.Service).db
    expect(yield* db.select().from(SessionTable).all()).toHaveLength(2)
    expect(yield* db.select().from(SessionInboxTable).all()).toEqual([])
    expect(yield* db.select().from(SessionMessageTable).all()).toEqual([])
    expect(yield* wire(one)).toEqual(firstWire)

    yield* Effect.promise(() => Bun.write(path.join(one, ".restore-writer-closed"), ""))
    const recovered = yield* Effect.promise(() =>
      client.experimental.externalSession.open({ directory: one, ...payload, externalSessionID: "busy" }),
    )
    expect(recovered.data).toMatchObject({ externalSessionID: "busy", readOnly: true })
    expect(recovered.data.sessionID).not.toBe(opened.data.sessionID)
    expect(yield* db.select().from(SessionTable).all()).toHaveLength(3)
    expect((yield* wire(one)).slice(firstWire.length)).toEqual([
      expect.objectContaining({ method: "initialize" }),
      expect.objectContaining({ method: "session/resume", params: { cwd: one, sessionId: "busy", mcpServers: [] } }),
    ])
  }),
)

it.live("projects only the read-only marker through session get and list on restart and event replay", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const directory = tmp.path
    const original = path.join(directory, "original.sqlite")
    const replayed = path.join(directory, "replayed.sqlite")
    const configure = (enabled: boolean) =>
      Effect.promise(() =>
        Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({
            experimental: { external_session_restore: enabled },
            providers: { [fixture.providerID]: { package: "", models: { fixed: {} } } },
          }),
        ),
      )
    const serve = (dbPath: string, registerFixture = false) =>
      Effect.gen(function* () {
        const server = yield* serveRoutes(
          {
            password: "fixture-restore-password",
            app: { channel: "local" },
            database: { path: dbPath },
            events: { persist: true },
            config: { directory, claude: false },
            models: { fetch: false },
            fs: { filewatcher: false },
          },
          registerFixture ? [AcpBackend.node.replace(AcpBackend.layer([...AcpBackend.builtins, fixture]))] : [],
        )
        const baseUrl = "http://opencode.local"
        const headers = { authorization: auth }
        const fetch: typeof globalThis.fetch = Object.assign(
          (url: URL | RequestInfo, init?: RequestInit) => server.fetch(String(url), init),
          { preconnect: () => {} },
        )
        return {
          client: OpenCode.make({ baseUrl, fetch, headers }),
          get: (id: string) => Effect.promise(() => server.fetch(`${baseUrl}/api/session/${id}`, { headers })),
          db: Context.get(server.context, Database.Service).db,
          bus: Context.get(server.context, Bus.Service),
          load: server.pluginsLoaded(directory),
        }
      })
    const projected = (
      server: Effect.Success<ReturnType<typeof serve>>,
      wrapper: Session.ID,
      ordinary: string,
      privateTarget: string,
    ) =>
      Effect.gen(function* () {
        // Direct URL is the first read, without a catalog, binding, or list response.
        const response = yield* server.get(wrapper)
        expect(response.status).toBe(200)
        const body = yield* Effect.promise(() => response.text())
        const direct = JSON.parse(body).data
        expect(direct).toMatchObject({ id: wrapper, location: { directory }, experimental: { readOnly: true } })
        expect(direct.experimental).toEqual({ readOnly: true })
        expect(yield* Effect.promise(() => server.client.session.get({ sessionID: wrapper }))).toEqual(direct)
        const list = yield* Effect.promise(() => server.client.session.list({ directory }))
        const control = yield* Effect.promise(() => server.client.session.get({ sessionID: ordinary }))
        expect(control).not.toHaveProperty("experimental")
        expect(list.data).toHaveLength(2)
        expect(list.data.find((item) => item.id === wrapper)).toEqual(direct)
        expect(list.data.find((item) => item.id === ordinary)).toEqual(control)
        expect(Object.keys(direct).sort()).toEqual([...Object.keys(control), "experimental"].sort())
        for (const text of [body, JSON.stringify(list)]) {
          for (const secret of [
            exact,
            privateTarget,
            fixture.id,
            creationMarker,
            "external_target",
            "externalTarget",
            "external_read_only",
            "externalSessionID",
            "adapterID",
          ])
            expect(text).not.toContain(secret)
        }
        return control
      })

    yield* configure(true)
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* serve(original, true)
        yield* server.load
        const ordinary = yield* Effect.promise(() =>
          server.client.session.create({ title: "Ordinary", location: { directory } }),
        )
        const opened = yield* Effect.promise(() =>
          server.client.experimental.externalSession.open({
            directory,
            adapterID: fixture.id,
            externalSessionID: exact,
          }),
        )
        const wrapper = Session.ID.make(opened.data.sessionID)
        const target = (yield* server.db.select().from(SessionTable).all()).find((row) => row.id === wrapper)
        const events = yield* server.db.select().from(EventTable).all()
        const wrapperEvent = events.find((event) => event.aggregate_id === wrapper)
        const ordinaryEvent = events.find((event) => event.aggregate_id === ordinary.id)
        if (!target?.external_target || !wrapperEvent || !ordinaryEvent)
          throw new Error("Missing fixture binding or creation event")
        expect(yield* projected(server, wrapper, ordinary.id, target.external_target)).toEqual(ordinary)
        return { wrapper, ordinary, privateTarget: target.external_target, wrapperEvent, ordinaryEvent }
      }),
    )
    yield* configure(false)
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* serve(original)
        const row = (yield* server.db.select().from(SessionTable).all()).find((row) => row.id === saved.wrapper)
        expect(row?.external_target).toBe(saved.privateTarget)
        expect(row?.external_read_only).toBe(true)
        expect(yield* projected(server, saved.wrapper, saved.ordinary.id, saved.privateTarget)).toEqual(saved.ordinary)
        expect(
          yield* Effect.promise(() => server.client.experimental.externalSession.catalog({ directory })),
        ).toMatchObject({ data: { adapters: [] } })
        // Clear the marker in this two-row fixture (the ordinary row is already false).
        // An inconsistent wrapper still fails closed with only the private binding present.
        yield* server.db.update(SessionTable).set({ external_read_only: false }).run()
        yield* projected(server, saved.wrapper, saved.ordinary.id, saved.privateTarget)
      }),
    )
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* serve(replayed)
        yield* server.load
        expect(yield* server.db.select().from(SessionTable).all()).toEqual([])
        for (const event of [saved.ordinaryEvent, saved.wrapperEvent])
          yield* server.bus.replay({ ...event, aggregateID: event.aggregate_id })
        const row = (yield* server.db.select().from(SessionTable).all()).find((row) => row.id === saved.wrapper)
        expect(row?.external_target).toBeNull()
        expect(row?.external_read_only).toBe(true)
        expect(yield* projected(server, saved.wrapper, saved.ordinary.id, saved.privateTarget)).toEqual(saved.ordinary)
        yield* Effect.promise(() =>
          server.client.session.update({ sessionID: saved.ordinary.id, title: "Renamed ordinary" }),
        )
        expect(yield* Effect.promise(() => server.client.session.get({ sessionID: saved.ordinary.id }))).toMatchObject({
          title: "Renamed ordinary",
        })
      }),
    )
    const wire = yield* Effect.promise(() => Bun.file(path.join(directory, "restore-wire.ndjson")).text())
    expect(
      wire
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).method),
    ).toEqual(["initialize", "session/resume"])
  }),
)
