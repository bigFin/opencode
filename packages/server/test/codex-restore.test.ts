import { expect } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { connectExistingCodexWriter } from "@opencode/core/session/acp/codex"
import { exactTargetKey } from "@opencode/core/session/acp/receipt"
import { Provider } from "@opencode/core/provider"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const endpoint = "/api/experimental/external-session"
const externalSessionID = "Opaque:Case/001 "
const test = process.platform === "win32" ? it.live.skip : it.live
test("does not resume to open Codex wrappers; reuses a scoped binding and keeps writer refusal on the writer connector", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const executable = path.join(tmp.path, "codex-launcher")
    yield* Effect.promise(() =>
      writeFile(
        executable,
        `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dir, "fixture", "codex-restore-agent.ts")}" "$@"\n`,
        { mode: 0o700 },
      ),
    )
    const names = ["restore-off", "codex-off", "no-provider", "on"]
    for (const name of names) {
      yield* Effect.promise(async () => {
        const directory = path.join(tmp.path, name)
        await mkdir(directory)
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({
            experimental: {
              all_flags: true,
              external_session_restore: name !== "restore-off",
              external_session_list: true,
              codex_acp_restore: name === "codex-off" ? undefined : true,
              antigravity: false,
            },
            providers: name === "no-provider" ? {} : { "codex-acp": { package: "" } },
          }),
        )
      })
    }
    const directory = path.join(tmp.path, "on")
    const wire = Effect.promise(async () => {
      const file = Bun.file(path.join(directory, "codex-wire.ndjson"))
      return (await file.exists())
        ? (await file.text())
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    })
    yield* withEnv({ OPENCODE_CODEX_ACP_PATH: executable }, () =>
      Effect.gen(function* () {
        const server = yield* serveRoutes({
          database: { path: ":memory:" },
          config: { directory: tmp.path, claude: false },
          models: { fetch: false },
          fs: { filewatcher: false },
          app: { channel: "local" },
        })
        const call = (name: string, input?: object) =>
          Effect.promise(async () => {
            const url = new URL(`${endpoint}${input ? "/open" : ""}`, "http://opencode.local")
            url.searchParams.set("directory", path.join(tmp.path, name))
            const response = await server.fetch(
              url,
              input && {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ adapterID: "codex-acp", ...input }),
              },
            )
            return { status: response.status, body: await response.json() }
          })
        for (const name of names) yield* server.pluginsLoaded(path.join(tmp.path, name))
        for (const name of names.slice(0, -1))
          expect(yield* call(name)).toMatchObject({ status: 200, body: { data: { adapters: [] } } })
        const locations = Context.get(server.context, LocationServiceMap.Service)
        expect(
          yield* Effect.gen(function* () {
            const registry = yield* AcpBackend.Service
            return yield* registry.get(Provider.ID.make("codex-acp"))
          }).pipe(
            Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
            Effect.scoped,
          ),
        ).toBeUndefined()
        expect(yield* withEnv({ OPENCODE_CODEX_ACP_PATH: "codex-on-PATH" }, () => call("on"))).toMatchObject({
          status: 200,
          body: { data: { adapters: [] } },
        })
        expect(yield* call("on")).toMatchObject({
          status: 200,
          body: { data: { adapters: [{ id: "codex-acp", exactID: false, listing: true }] } },
        })
        for (const input of [{}, { externalSessionID: " " }, { externalSessionID, command: [executable] }])
          expect(yield* call("on", input)).toMatchObject({ status: 400 })
        expect(yield* wire).toEqual([])
        expect(yield* call("on", { externalSessionID })).toMatchObject({ status: 409, body: { reason: "unsupported" } })
        expect(yield* wire).toEqual([])
        const fetch: typeof globalThis.fetch = Object.assign(
          (url: URL | RequestInfo, init?: RequestInit) => server.fetch(String(url), init),
          { preconnect: () => {} },
        )
        const client = OpenCode.make({ baseUrl: "http://opencode.local", fetch })
        const seeded = yield* Effect.promise(() => client.session.create({ location: { directory } }))
        const db = Context.get(server.context, Database.Service).db
        yield* db.$client.unsafe("UPDATE session_v2 SET external_target = ?, external_read_only = 1 WHERE id = ?", [
          exactTargetKey({ directory, backendID: "codex-acp", sessionId: externalSessionID }),
          seeded.id,
        ])
        expect(yield* call("on", { externalSessionID })).toMatchObject({
          status: 200,
          body: { data: { sessionID: seeded.id, externalSessionID, readOnly: true } },
        })
        expect(yield* call("on", { externalSessionID: externalSessionID.trim() })).toMatchObject({
          status: 409,
          body: { reason: "unsupported" },
        })
        expect(yield* wire).toEqual([])
        for (const [mode, status, reason] of [
          ["wrong-version", 409, "unsupported"],
          ["load-only", 409, "unsupported"],
          ["initialize-error", 502, undefined],
          ["wrong-code", 502, undefined],
          ["wrong-id", 502, undefined],
          ["message-only", 502, undefined],
          ["busy", 409, "busy"],
          ["ok", 200, undefined],
        ] as const) {
          yield* Effect.promise(() => Bun.write(path.join(directory, "codex-mode"), mode))
          const result = yield* Effect.tryPromise(async (signal) => {
            const peer = await connectExistingCodexWriter(
              directory,
              {
                requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
                sessionUpdate: () => {},
              },
              signal,
              externalSessionID,
            )
            await peer.close()
            return peer.sessionId
          }).pipe(Effect.result)
          if (status === 200) expect(result).toMatchObject({ _tag: "Success", success: externalSessionID })
          else {
            expect(result._tag).toBe("Failure")
            if (result._tag === "Failure") {
              if (reason) expect(result.failure.cause).toMatchObject({ reason })
              else expect(result.failure.cause).not.toHaveProperty("reason")
            }
          }
        }
        const requests = yield* wire
        expect(requests.map((entry) => entry.method)).toEqual([
          "initialize",
          "initialize",
          "initialize",
          ...Array.from({ length: 5 }, () => ["initialize", "session/resume"]).flat(),
        ])
        expect(requests.filter((entry) => entry.method === "session/resume").map((entry) => entry.params)).toEqual(
          Array.from({ length: 5 }, () => ({ sessionId: externalSessionID, cwd: directory, mcpServers: [] })),
        )
      }),
    )
  }))
