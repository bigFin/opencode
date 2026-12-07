import { expect } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const endpoint = "/api/experimental/external-session"
const externalSessionID = "00000000-0000-4000-8000-000000000001"

const test = process.platform === "win32" ? it.live.skip : it.live
test("qualifies built-in Antigravity restore without discovery or non-resume fallback", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const bin = path.join(tmp.path, "bin")
    yield* Effect.promise(async () => {
      await mkdir(bin)
      await writeFile(
        path.join(bin, "agy"),
        `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dir, "fixture", "antigravity-restore-agent.ts")}" "$@"\n`,
        { mode: 0o700 },
      )
    })
    const names = ["opted-off", "agy-off", "unconfigured", "on"]
    for (const name of names) {
      yield* Effect.promise(async () => {
        const directory = path.join(tmp.path, name)
        await mkdir(directory)
        await Bun.write(path.join(directory, "agy-mode"), "success")
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({
            plugins: ["-opencode.provider.antigravity"],
            experimental: {
              antigravity: name !== "agy-off",
              external_session_restore: name === "opted-off" ? undefined : true,
            },
            providers: name === "unconfigured" ? {} : { antigravity: { package: "" } },
          }),
        )
      })
    }
    const directory = path.join(tmp.path, "on")
    const wire = Effect.promise(async () => {
      const file = Bun.file(path.join(directory, "agy-wire.ndjson"))
      return (await file.exists())
        ? (await file.text())
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    })
    yield* withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }, () =>
      Effect.gen(function* () {
        const server = yield* serveRoutes({
          database: { path: ":memory:" },
          config: { directory: tmp.path, claude: false },
          models: { fetch: false },
          fs: { filewatcher: false },
          app: { channel: "local" },
        })
        const call = (pathname: string, name: string, externalID?: string) =>
          Effect.promise(async () => {
            const url = new URL(pathname, "http://opencode.local")
            url.searchParams.set("directory", path.join(tmp.path, name))
            const response = await server.fetch(
              url,
              externalID === undefined
                ? undefined
                : {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ adapterID: "antigravity", externalSessionID: externalID }),
                  },
            )
            return { status: response.status, body: await response.json() }
          })
        for (const name of names) yield* server.pluginsLoaded(path.join(tmp.path, name))
        for (const name of names.slice(0, -1))
          expect(yield* call(endpoint, name)).toMatchObject({ status: 200, body: { data: { adapters: [] } } })
        expect(yield* call(endpoint, "on")).toMatchObject({
          status: 200,
          body: { data: { adapters: [{ id: "antigravity", exactID: true, listing: false }] } },
        })
        expect(yield* call(`${endpoint}/open`, "on", `${externalSessionID} `)).toMatchObject({
          status: 409,
          body: { reason: "refused" },
        })
        expect(yield* wire).toEqual([])
        for (const [mode, status, reason] of [
          ["wrong-version", 409, "unsupported"],
          ["load-only", 409, "unsupported"],
          ["generic-error", 502, undefined],
          ["wrong-id", 409, "refused"],
          ["no-echo", 409, "refused"],
          ["success", 200, undefined],
        ] as const) {
          yield* Effect.promise(() => Bun.write(path.join(directory, "agy-mode"), mode))
          const opened = yield* call(`${endpoint}/open`, "on", externalSessionID)
          expect(opened.status).toBe(status)
          if (reason) expect(opened.body).toMatchObject({ reason })
          if (status === 502) expect(opened.body).toMatchObject({ _tag: "ExternalRestoreUnknownError" })
          if (status === 200) expect(opened.body.data).toMatchObject({ externalSessionID, readOnly: true })
        }
        const requests = yield* wire
        expect(requests.map((entry) => entry.method)).toEqual([
          "initialize",
          "initialize",
          "initialize",
          "session/resume",
          "initialize",
          "session/resume",
          "initialize",
          "session/resume",
          "initialize",
          "session/resume",
        ])
        expect(requests.filter((entry) => entry.method === "session/resume").map((entry) => entry.params)).toEqual(
          Array.from({ length: 4 }, () => ({ sessionId: externalSessionID, cwd: directory, mcpServers: [] })),
        )
      }),
    )
  }))
