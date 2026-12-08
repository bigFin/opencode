import { expect } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { KVTable } from "@opencode/core/kv/sql"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { verifyReadScope } from "@opencode/core/session/acp/verify-read-scope"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Provider } from "@opencode/schema/provider"
import { Context, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const adapterID = Provider.ID.make("codex-scope-fixture")
const withoutGateway = Provider.ID.make("codex-scope-without-gateway")
const externalSessionID = "Opaque:Scope/Selected-A"
const otherID = "opaque:Scope/Selected-B"
const preview = "synthetic-indexed-preview-must-not-escape"
const stale = "synthetic-stale-native-path-must-not-escape"
const agent = path.join(import.meta.dir, "fixture", "codex-scope-agent.ts")
const test = process.platform === "win32" ? it.live.skip : it.live

test(
  "admits exactly scoped wrappers without projecting indexed previews or granting send",
  () =>
    Effect.gen(function* () {
      const { path: root } = yield* tmpdirScoped()
      const selected = path.join(root, "selected")
      const other = path.join(root, "other")
      const alias = path.join(root, "symlink")
      yield* Effect.promise(async () => {
        await Promise.all([mkdir(selected), mkdir(other)])
        await symlink(selected, alias)
      })
      const fixture = {
        id: adapterID,
        name: "Codex scope recording fixture",
        providerID: adapterID,
        restoreOnly: true,
        verifyRead: (cwd, signal, id) =>
          verifyReadScope([process.execPath, agent, root], cwd, id, signal, { providerID: "proof" }),
      } satisfies AcpBackend.ExistingDescriptor & { readonly restoreOnly: true }
      const noGateway = {
        ...fixture,
        id: withoutGateway,
        providerID: withoutGateway,
        verifyRead: (cwd, signal, id) => verifyReadScope([process.execPath, agent, root], cwd, id, signal),
      } satisfies AcpBackend.ExistingDescriptor & { readonly restoreOnly: true }
      const host = yield* serveRoutes(
        {
          config: {
            directory: path.join(root, "config"),
            claude: false,
            content: JSON.stringify({
              experimental: { external_session_restore: true, external_session_first_send: true, antigravity: false },
              providers: { [adapterID]: { package: "" }, [withoutGateway]: { package: "" } },
            }),
          },
          database: { path: ":memory:" },
          events: { persist: true },
          fs: { filewatcher: false },
          models: { fetch: false },
        },
        [AcpBackend.node.replace(AcpBackend.layer([fixture, noGateway]))],
      )
      yield* host.pluginsLoaded(selected)
      yield* host.pluginsLoaded(other)
      yield* host.pluginsLoaded(alias)
      const listener = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => host.handler(request) })),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const endpoint = `http://127.0.0.1:${listener.port}/api/experimental/external-session`
      const mode = (value: string) => Effect.promise(() => Bun.write(path.join(root, "scope-mode"), value))
      const wire = Effect.promise(async () => {
        const file = Bun.file(path.join(root, "scope-wire.ndjson"))
        return (await file.exists())
          ? (await file.text())
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line))
          : []
      })
      const call = (route: string, directory: string, payload?: object) =>
        Effect.promise(async () => {
          const res = await fetch(
            `${endpoint}${route}?${new URLSearchParams({ directory })}`,
            payload && {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            },
          )
          const body = await res.text()
          expect(body).not.toContain(preview)
          expect(body).not.toContain(stale)
          return { status: res.status, body: JSON.parse(body) }
        })
      const open = (directory = selected, id = externalSessionID, adapter = adapterID) =>
        call("/open", directory, { adapterID: adapter, externalSessionID: id })
      const methods = {
        init: {
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: { _meta: { codexSessionReadScope: { version: 1 } } } },
        },
        verify: (cwd: string, sessionId: string) => ({
          method: "_session/verifyReadScope",
          params: { cwd, sessionId },
        }),
      }
      const checked = (start: number, expected: { method: string; params: object }[]) =>
        Effect.gen(function* () {
          const observed = (yield* wire).slice(start)
          expect(observed.map(({ method, params }) => ({ method, params }))).toEqual(expected)
          if (observed.length) expect(() => process.kill(observed[0].pid, 0)).toThrow()
        })
      const db = Context.get(host.context, Database.Service).db
      const before = yield* db.select().from(EventTable).all()
      expect(yield* call("", selected)).toMatchObject({
        status: 200,
        body: { data: { adapters: [adapterID, withoutGateway].map((id) => ({ id, exactID: true, listing: false })) } },
      })
      expect(yield* wire).toEqual([])
      const generic = {
        status: 409,
        body: {
          _tag: "ExternalRestoreRejectedError",
          reason: "refused",
          message: "The harness refused to open the exact external session.",
        },
      }
      yield* mode("ok")
      expect(yield* open(alias)).toEqual(generic)
      expect(yield* open(selected, externalSessionID + " ")).toEqual(generic)
      yield* checked(0, [])
      for (const [scenario, count] of [
        ...[
          "unadvertised",
          "pin",
          "protocol",
          "version",
          "extension-extra",
          "early",
          "preanswered",
          "gateway-early",
        ].map((name) => [name, 1] as const),
        ...[
          "refused",
          "malformed-refusal",
          "stale",
          "malformed",
          "utf8",
          "oversize",
          "truncated",
          "disconnect",
          "replay",
          "replay-after",
          "callback",
          "status-duplicate",
          "status-malformed",
          "frame-extra",
          "wrong-rpc-id",
          "false",
          "empty",
          "result-extra",
          "duplicate-fields",
          "bad-exit",
          "timeout",
          "gateway-unadvertised",
          "gateway-unopted",
          "gateway-callback",
          "gateway-legacy-extra",
          "gateway-legacy-long",
          "gateway-modern-extra",
          "gateway-modern-multiple",
          "gateway-modern-other",
          "gateway-modern-inactive",
          "gateway-mixed",
          "gateway-duplicate",
          "gateway-late",
          "gateway-no-scope",
        ].map((name) => [name, 2] as const),
      ]) {
        yield* mode(scenario)
        const start = (yield* wire).length
        expect({
          scenario,
          reply: yield* open(selected, externalSessionID, scenario === "gateway-unopted" ? withoutGateway : adapterID),
        }).toEqual({ scenario, reply: generic })
        yield* checked(start, [methods.init, methods.verify(selected, externalSessionID)].slice(0, count))
      }
      expect(yield* db.select().from(SessionTable).all()).toEqual([])
      expect(yield* db.select().from(EventTable).all()).toEqual(before)
      expect(yield* db.select().from(KVTable).all()).toEqual([])

      yield* mode("gateway-coalesced")
      const start = (yield* wire).length
      const opened = yield* open(selected + "/.")
      expect(opened).toMatchObject({
        status: 200,
        body: {
          location: { directory: selected },
          data: { adapterID, externalSessionID, readOnly: true, history: "unavailable" },
        },
      })
      const first = opened.body.data.sessionID
      yield* checked(start, [methods.init, methods.verify(selected, externalSessionID)])
      // Local wrapper reuse is not a fresh native assertion and confers no
      // permission for a later scope, history read, or writer operation.
      yield* mode("stale")
      expect(yield* open()).toEqual(opened)
      yield* checked(start, [methods.init, methods.verify(selected, externalSessionID)])
      yield* mode("ok")
      const differentScope = (yield* wire).length
      expect(yield* open(other)).toEqual(generic)
      yield* checked(differentScope, [methods.init, methods.verify(other, externalSessionID)])
      yield* mode("status-coalesced")
      const secondStart = (yield* wire).length
      const second = yield* open(selected, otherID)
      expect(second).toMatchObject({
        status: 200,
        body: { data: { adapterID, externalSessionID: otherID, readOnly: true, history: "unavailable" } },
      })
      expect(second.body.data.sessionID).not.toBe(first)
      yield* checked(secondStart, [methods.init, methods.verify(selected, otherID)])
      const destination = { sessionID: first, adapterID, externalSessionID }
      expect(yield* call("/first-send-capability", selected, destination)).toEqual({
        status: 200,
        body: { canSend: false },
      })
      expect(
        yield* call("/first-send-review", selected, { ...destination, text: "Synthetic no-send control." }),
      ).toMatchObject({ status: 404 })
      yield* checked(secondStart, [methods.init, methods.verify(selected, otherID)])
      const sessions = yield* db.select().from(SessionTable).all()
      expect(sessions).toHaveLength(2)
      expect(yield* db.select().from(SessionInboxTable).all()).toEqual([])
      expect(yield* db.select().from(SessionMessageTable).all()).toEqual([])
      expect(yield* db.select().from(KVTable).all()).toEqual([])
      const stored = JSON.stringify([sessions, yield* db.select().from(EventTable).all()])
      expect(stored).not.toContain(preview)
      expect(stored).not.toContain(stale)
    }),
  90_000,
)
