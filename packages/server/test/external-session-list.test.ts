import { expect } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { OpenCode as PromiseClient } from "@opencode/client"
import { OpenCode } from "@opencode/client/effect"
import { Database } from "@opencode/core/database/database"
import { KVTable } from "@opencode/core/kv/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { codexBackend } from "@opencode/core/session/acp/codex"
import { SessionTable } from "@opencode/core/session/sql"
import { Location } from "@opencode/schema/location"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { withEnv } from "../../core/test/fixture/env"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const command = [process.execPath, path.join(import.meta.dir, "fixture", "external-list-agent.ts")] as const
const fixture = {
  id: "fixture:Case",
  name: "Listing fixture",
  providerID: Provider.ID.make("fixture-list"),
  restoreOnly: true,
  connectExisting: async () => {
    throw new Error("List must not restore")
  },
  listing: () => ({ command, qualified: ({ agentInfo }) => agentInfo?.name === "qualified-fixture" }),
} satisfies AcpBackend.ExistingDescriptor & { readonly restoreOnly: true }
const exactOnly = {
  ...fixture,
  id: "exact-only",
  providerID: Provider.ID.make("fixture-exact"),
  listing: undefined,
}

// The scoped launcher is a POSIX operator executable.
const posixTest = process.platform === "win32" ? it.live.skip : it.live
posixTest("advertises a scoped-list-only Codex adapter without granting exact-ID restore", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const directory = yield* Effect.promise(() => realpath(tmp.path))
    const launcher = path.join(directory, "list")
    const profile = path.join(directory, "profile")
    yield* Effect.promise(async () => {
      await mkdir(profile, { mode: 0o700 })
      await writeFile(launcher, "#!/bin/sh\nexit 1\n", { mode: 0o700 })
      await Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          experimental: {
            external_session_restore: true,
            external_session_list: true,
            codex_acp_restore: true,
          },
          providers: { [codexBackend.providerID]: { package: "" } },
        }),
      )
    })
    yield* withEnv(
      {
        OPENCODE_CODEX_SCOPED_LIST_PATH: launcher,
        OPENCODE_CODEX_BINARY_PATH: launcher,
        OPENCODE_CODEX_PROFILE_PATH: profile,
        OPENCODE_CODEX_ACP_PATH: undefined,
        OPENCODE_CODEX_SCOPED_RESTORE_PATH: undefined,
      },
      () =>
        Effect.gen(function* () {
          const host = yield* serveRoutes(
            {
              database: { path: ":memory:" },
              config: { directory, claude: false },
              models: { fetch: false },
              fs: { filewatcher: false },
            },
            [AcpBackend.node.replace(AcpBackend.layer([codexBackend]))],
          )
          yield* host.pluginsLoaded(directory)
          const catalog = yield* Effect.promise(async () => {
            const response = await host.fetch(
              `http://opencode.local/api/experimental/external-session?${new URLSearchParams({ directory })}`,
            )
            return { status: response.status, body: await response.json() }
          })
          expect(catalog).toMatchObject({
            status: 200,
            body: { data: { adapters: [{ id: "codex-acp", name: "Codex ACP", exactID: false, listing: true }] } },
          })
        }),
    )
  }),
)

it.live("lists opted-in metadata through both clients without booting, opening, writing, or falling back", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const dirs = ["on", "off", "restore-off", "cold"].map((name) => path.join(root, name))
    const [directory, off, restoreOff, cold] = dirs
    yield* Effect.promise(() =>
      Promise.all(
        dirs.map(async (cwd) => {
          await mkdir(cwd)
          await Bun.write(
            path.join(cwd, "opencode.json"),
            JSON.stringify({
              experimental: {
                all_flags: true,
                antigravity: false,
                external_session_restore: cwd !== restoreOff,
                external_session_list: cwd === off ? undefined : true,
              },
              providers: { [fixture.providerID]: { package: "" }, [exactOnly.providerID]: { package: "" } },
            }),
          )
        }),
      ),
    )
    const host = yield* serveRoutes(
      {
        password: "fixture-secret",
        database: { path: ":memory:" },
        config: { directory: root, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      [AcpBackend.node.replace(AcpBackend.layer([fixture, exactOnly]))],
    )
    const listener = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => host.handler(request) })),
      (listener) => Effect.promise(() => listener.stop(true)),
    )
    const authorization = `Basic ${btoa("opencode:fixture-secret")}`
    const baseUrl = listener.url.origin
    const endpoint = "/api/experimental/external-session/list"
    const list = (
      body: object | string,
      query = new URLSearchParams({ directory }).toString(),
      headers?: HeadersInit,
    ) =>
      Effect.promise(async () => {
        const response = await fetch(`${baseUrl}${endpoint}?${query}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization, ...headers },
          body: typeof body === "string" ? body : JSON.stringify({ adapterID: fixture.id, ...body }),
        })
        return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() }
      })
    const getWire = Effect.promise(async () => {
      const file = Bun.file(path.join(directory, "list-wire.ndjson"))
      return (await file.exists())
        ? (await file.text())
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    })
    const locations = Context.get(host.context, LocationServiceMap.Service)
    const coldRef = Location.Ref.make({ directory: AbsolutePath.make(cold) })
    expect(yield* list({}, new URLSearchParams({ directory: cold }).toString())).toMatchObject({
      status: 404,
      body: { reason: "location-not-ready" },
    })
    expect(yield* locations.has(coldRef)).toBe(false)
    for (const cwd of [directory, off, restoreOff]) yield* host.pluginsLoaded(cwd)
    const client = PromiseClient.make({ baseUrl, headers: { authorization } })
    const api = client.experimental.externalSession
    const catalog = yield* Effect.promise(() => api.catalog({ directory }))
    expect(catalog.data.adapters).toEqual([
      { id: fixture.id, name: fixture.name, exactID: true, listing: true },
      { id: exactOnly.id, name: exactOnly.name, exactID: true, listing: false },
    ])
    expect((yield* Effect.promise(() => api.catalog({ directory: off }))).data.adapters).toEqual(
      catalog.data.adapters.map((item) => ({ ...item, listing: false })),
    )
    for (const cwd of [off, restoreOff])
      expect(yield* list({}, new URLSearchParams({ directory: cwd }).toString())).toMatchObject({
        status: 404,
        body: { reason: "disabled" },
      })
    expect(yield* list({}, undefined, { authorization: "" })).toMatchObject({ status: 401 })
    expect(yield* list({}, undefined, { origin: "https://foreign.invalid" })).toMatchObject({ status: 403 })
    expect(yield* list({}, undefined, { "content-type": "text/plain" })).toMatchObject({ status: 400 })
    expect(yield* list(" ".repeat(33 * 1024) + JSON.stringify({ adapterID: fixture.id }))).toMatchObject({
      status: 400,
    })
    expect(yield* list({}, "")).toMatchObject({ status: 400 })
    expect(yield* list({}, `directory=${directory}&directory=${directory}`)).toMatchObject({ status: 400 })
    expect(yield* list({}, `directory=${directory}&workspaceID=wrk_fixture`)).toMatchObject({
      status: 404,
      body: { reason: "unsupported-location" },
    })
    for (const adapterID of [exactOnly.id, "fixture:case", " Fixture:Case "])
      expect(yield* list({ adapterID })).toMatchObject({ status: 404, body: { reason: "adapter-unavailable" } })
    for (const payload of [
      { cursor: " " },
      { cursor: "𝒜".repeat(1100) },
      { cursor: "\ud800" },
      { cursor: null },
      { cursor: "x".repeat(64 * 1024) },
      { command },
      { cwd: cold },
    ])
      expect(yield* list(payload)).toMatchObject({
        status: 400,
        body: { message: "Invalid external session list payload." },
      })
    expect(yield* getWire).toEqual([])

    const db = Context.get(host.context, Database.Service).db
    const before = yield* db.select().from(KVTable).all()
    const first = yield* Effect.promise(() => api.list({ directory: `${directory}/.`, adapterID: fixture.id }))
    expect(first).toEqual({
      location: catalog.location,
      data: {
        adapterID: fixture.id,
        sessions: [{ externalSessionID: "Opaque:Case/001 ", title: "Same title" }],
        nextCursor: "opaque Page/002 ",
      },
    })
    const second = yield* Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const effectClient = yield* OpenCode.make({ baseUrl }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          http.pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", authorization))),
        ),
      )
      return yield* effectClient.experimental.externalSession.list({
        directory,
        adapterID: fixture.id,
        cursor: first.data.nextCursor,
      })
    }).pipe(Effect.provide(FetchHttpClient.layer))
    expect(String(second.location.directory)).toBe(catalog.location.directory)
    expect(second.data).toEqual({
      adapterID: fixture.id,
      sessions: [{ externalSessionID: "opaque:Case/001 ", title: "Same title" }],
    })
    expect(yield* list({}, undefined, { origin: baseUrl })).toEqual({ status: 200, cache: "no-store", body: first })
    const wire = yield* getWire
    expect(wire.map((frame) => frame.method)).toEqual(
      Array.from({ length: 3 }, () => ["initialize", "session/list"]).flat(),
    )
    expect(wire.filter((frame) => frame.method === "session/list").map((frame) => frame.params)).toEqual([
      { cwd: directory },
      { cwd: directory, cursor: "opaque Page/002 " },
      { cwd: directory },
    ])

    for (const cursor of ["duplicate", "wrong-directory", "malformed", "bad-title", "many", "stuck"])
      expect(yield* list({ cursor })).toMatchObject({ status: 502, body: { reason: "invalid-page" } })
    for (const cursor of ["large", "callback"])
      expect(yield* list({ cursor })).toMatchObject({ status: 502, body: { reason: "peer-failed" } })
    for (const mode of ["no-list", "wrong-peer"]) {
      yield* Effect.promise(() => Bun.write(path.join(directory, "list-mode"), mode))
      expect(yield* list({})).toMatchObject({ status: 409, body: { _tag: "ExternalListUnsupportedError" } })
    }
    const all = yield* getWire
    expect(all.slice(wire.length).map((frame) => frame.method)).toEqual([
      ...Array.from({ length: 8 }, () => ["initialize", "session/list"]).flat(),
      "initialize",
      "initialize",
    ])
    expect(yield* db.select().from(SessionTable).all()).toEqual([])
    expect(yield* db.select().from(KVTable).all()).toEqual(before)
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, "forbidden-write")).exists())).toBe(false)
  }),
)
