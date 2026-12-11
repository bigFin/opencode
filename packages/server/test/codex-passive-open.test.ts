import { expect } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { KVTable } from "@opencode/core/kv/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { codexBackend, connectExistingCodexWriter } from "@opencode/core/session/acp/codex"
import { verifyPassiveCodexRead } from "@opencode/core/session/acp/passive-read"
import { RestoreRejection } from "@opencode/core/session/acp/restore-rejection"
import { stageExisting } from "@opencode/core/session/acp/stage-existing"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Location } from "@opencode/schema/location"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const endpoint = "/api/experimental/external-session"
const externalSessionID = "Opaque:Case/Passive "
const secret = "synthetic-replay-content-must-not-escape"
const adapterID = Provider.ID.make("codex-passive-fixture")
const agent = path.join(import.meta.dir, "fixture", "passive-read-agent.ts")
const command = [process.execPath, agent] as const
const test = process.platform === "win32" ? it.live.skip : it.live

test(
  "uses only bounded exact passive reading for wrapper admission and stages no fallback",
  () =>
    Effect.gen(function* () {
      const { path: directory } = yield* tmpdirScoped()
      const launch = path.join(directory, "fixture-launcher")
      yield* Effect.promise(() =>
        writeFile(launch, `#!/bin/sh\nexec "${process.execPath}" "${agent}" "$@"\n`, { mode: 0o700 }),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({
            experimental: {
              external_session_restore: true,
              external_session_first_send: true,
              codex_acp_first_send: true,
              antigravity: false,
            },
            providers: { [adapterID]: { package: "" } },
          }),
        ),
      )
      const mode = (value: string) => Effect.promise(() => Bun.write(path.join(directory, "passive-mode"), value))
      const wire = Effect.promise(async () => {
        const file = Bun.file(path.join(directory, "passive-wire.ndjson"))
        return (await file.exists())
          ? (await file.text())
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line))
          : []
      })
      const policy = {
        id: "held-writer-test",
        revision: "a".repeat(64),
        disclosure: "Synthetic recording fixture only.",
      }
      const backend = {
        id: adapterID,
        name: "Passive recording fixture",
        providerID: adapterID,
        restoreOnly: true,
        async verifyRead(cwd, signal, id) {
          // Synthetic membership, independent of the request passed to the ACP
          // reader. No native cwd claim is inferred from `_session/read`.
          if (id !== externalSessionID || cwd !== directory)
            throw new RestoreRejection("refused", "Wrong fixture binding")
          await verifyPassiveCodexRead(command, cwd, id, signal)
        },
        firstSendFlag: "codex_acp_first_send",
        firstSendPolicy: () => ({
          policy,
          connectExisting: (cwd, client, signal, id) =>
            connectExistingCodexWriter([launch], cwd, client, signal, id, {}),
          verify: () => false, // This fixture can demonstrate writer refusal but can never send.
        }),
      } satisfies AcpBackend.ExistingDescriptor & { readonly restoreOnly: true }
      yield* withEnv({ OPENCODE_CODEX_ACP_PATH: launch }, () =>
        Effect.gen(function* () {
          const host = yield* serveRoutes(
            {
              config: { directory, claude: false },
              database: { path: ":memory:" },
              events: { persist: true },
              fs: { filewatcher: false },
              models: { fetch: false },
            },
            [AcpBackend.node.replace(AcpBackend.layer([backend]))],
          )
          yield* host.pluginsLoaded(directory)
          const fetch: typeof globalThis.fetch = Object.assign(
            (url: URL | RequestInfo, init?: RequestInit) => host.fetch(String(url), init),
            { preconnect: () => {} },
          )
          const client = OpenCode.make({ baseUrl: "http://opencode.local", fetch })
          const api = client.experimental.externalSession
          const catalog = yield* Effect.promise(() => api.catalog({ directory }))
          expect(catalog.data.adapters).toEqual([{ id: adapterID, name: backend.name, exactID: true, listing: false }])
          expect(yield* wire).toEqual([])
          const target = { adapterID, externalSessionID }
          const open = (suffix = "", payload = target) =>
            Effect.promise(async () => {
              const response = await host.fetch(
                `http://opencode.local${endpoint}/open?${new URLSearchParams({ directory: directory + suffix })}`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(payload),
                },
              )
              return { status: response.status, body: await response.json() }
            })
          const database = Context.get(host.context, Database.Service)
          const db = database.db
          const before = yield* db.select().from(EventTable).all()
          expect(yield* open("", { ...target, externalSessionID: externalSessionID.trim() })).toMatchObject({
            status: 409,
            body: { reason: "refused" },
          })
          expect(yield* wire).toEqual([])
          for (const [setting, status, expected] of [
            ["early", 502, ["initialize"]],
            ["wrong-version", 409, ["initialize"]],
            ["wrong-protocol", 409, ["initialize"]],
            ["no-read", 409, ["initialize"]],
            ...[
              "wrong-id",
              "malformed",
              "utf8",
              "oversize",
              "too-many",
              "too-large",
              "callback",
              "empty",
              "metadata-only",
              "bad-content",
              "partial",
              "eof",
              "truncated",
              "bad-result",
              "late",
              "bad-exit",
              "read-error",
              "timeout",
            ].map((setting) => [setting, 502, ["initialize", "_session/read"]] as const),
          ] as const) {
            yield* mode(setting)
            const start = (yield* wire).length
            const refused = yield* open()
            expect([setting, refused.status]).toEqual([setting, status])
            expect(refused.body).toMatchObject(
              status === 409 ? { reason: "unsupported" } : { _tag: "ExternalRestoreUnknownError" },
            )
            expect(JSON.stringify(refused)).not.toContain(secret)
            const requests = (yield* wire).slice(start)
            expect(requests.map((frame) => frame.method)).toEqual([...expected])
            expect(() => process.kill(requests[0].pid, 0)).toThrow()
          }
          expect(yield* db.select().from(SessionTable).all()).toEqual([])
          expect(yield* db.select().from(EventTable).all()).toEqual(before)
          expect(yield* db.select().from(KVTable).all()).toEqual([])

          yield* mode("held")
          const start = (yield* wire).length
          const opened = yield* open("/.")
          expect(opened).toMatchObject({
            status: 200,
            body: { location: { directory }, data: { ...target, readOnly: true, history: "unavailable" } },
          })
          expect(JSON.stringify(opened)).not.toContain(secret)
          const sessionID: string = opened.body.data.sessionID
          const readable = (yield* wire).slice(start)
          expect(readable.map(({ method, params }) => [method, params])).toEqual([
            ["initialize", { protocolVersion: 1, clientCapabilities: {} }],
            ["_session/read", { sessionId: externalSessionID }],
          ])
          expect(() => process.kill(readable[0].pid, 0)).toThrow()
          yield* mode("malformed")
          expect(yield* open()).toEqual(opened)
          expect((yield* wire).slice(start)).toEqual(readable)

          const at = Context.get(host.context, LocationServiceMap.Service).get(
            Location.Ref.make({ directory: AbsolutePath.make(directory) }),
          )
          const stage = (descriptor: typeof backend | typeof codexBackend) =>
            stageExisting({
              backend: descriptor,
              sessionId: externalSessionID,
            }).pipe(Effect.provide(at), Effect.provideService(Database.Service, database), Effect.scoped)
          expect(yield* stage(codexBackend).pipe(Effect.flip)).toBeDefined()
          expect(yield* stage(backend).pipe(Effect.flip)).toBeDefined()
          expect(yield* db.select().from(KVTable).all()).toEqual([])
          yield* mode("held")
          expect(yield* stage(backend)).toMatchObject({
            target: { directory, backendID: adapterID, sessionId: externalSessionID },
          })

          const draft = { directory, ...target, sessionID, text: "Synthetic confirmation, refused by held writer." }
          const review = yield* Effect.promise(() => api.firstSendReview(draft))
          const beforeConfirm = (yield* wire).length
          expect(
            yield* Effect.tryPromise(() =>
              api.firstSendConfirm({
                ...draft,
                reviewID: review.reviewID,
                policy: { id: policy.id, revision: policy.revision },
              }),
            ).pipe(Effect.flip),
          ).toMatchObject({ cause: { reason: "busy" } })
          expect(yield* Effect.promise(() => api.firstSendStatus(draft))).toEqual({ status: "not-attempted" })
          expect((yield* wire).slice(beforeConfirm).map((frame) => frame.method)).toEqual([
            "initialize",
            "session/resume",
          ])
          const get = yield* Effect.promise(() => client.session.get({ sessionID }))
          expect(get.experimental).toEqual({ readOnly: true })
          expect(JSON.stringify(get)).not.toContain(secret)
          expect(yield* db.select().from(SessionTable).all()).toHaveLength(1)
          expect(yield* db.select().from(SessionInboxTable).all()).toEqual([])
          expect(yield* db.select().from(SessionMessageTable).all()).toEqual([])
          expect(JSON.stringify(yield* db.select().from(EventTable).all())).not.toContain(secret)
        }),
      )
    }),
  60_000,
)
