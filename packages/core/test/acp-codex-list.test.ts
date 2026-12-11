import { expect } from "bun:test"
import { chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { codexBackend } from "../src/session/acp/codex"
import { listAcpSessions } from "../src/session/acp/connection"
import { withEnv } from "./fixture/env"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The operator launchers and executable permissions are POSIX-specific.
const test = process.platform === "win32" ? it.live.skip : it.live

test("scoped Codex listing validates canonical private paths and launches with no inherited environment", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const directory = yield* Effect.promise(() => realpath(tmp.path))
    const list = path.join(directory, "list.ts")
    const binary = path.join(directory, "codex")
    const profile = path.join(directory, "profile")
    const alias = path.join(directory, "alias")
    const legacy = path.join(directory, "legacy")
    yield* Effect.promise(async () => {
      await mkdir(profile, { mode: 0o700 })
      await writeFile(binary, "", { mode: 0o700 })
      await writeFile(legacy, "", { mode: 0o700 })
      await symlink(list, alias)
      await writeFile(
        list,
        `#!${process.execPath}
import { createInterface } from "node:readline"
await Bun.write("launch.json", JSON.stringify({ env: process.env, args: process.argv.slice(2) }))
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  const result = request.method === "initialize"
    ? { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.13.0" },
        agentCapabilities: { sessionCapabilities: { list: {} } } }
    : { sessions: [] }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
}
`,
        { mode: 0o700 },
      )
    })
    yield* withEnv(
      {
        OPENCODE_CODEX_SCOPED_LIST_PATH: list,
        OPENCODE_CODEX_BINARY_PATH: binary,
        OPENCODE_CODEX_PROFILE_PATH: profile,
        OPENCODE_CODEX_ACP_PATH: legacy,
        OPENCODE_CODEX_SCOPED_RESTORE_PATH: undefined,
        OPENCODE_TEST_LIST_SENTINEL: "must not escape",
      },
      () =>
        Effect.gen(function* () {
          const listing = codexBackend.listing?.(directory)
          if (!listing) throw new Error("Scoped listing unavailable")
          expect(listing.env).toEqual({})
          expect(listing.ignoredNotifications).toBeUndefined()
          expect(codexBackend.existingAvailable?.()).toBe(true)
          expect(
            yield* Effect.promise(() => listAcpSessions(listing, directory, undefined, AbortSignal.timeout(5000))),
          ).toEqual({ sessions: [] })
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "launch.json")).json())).toEqual({
            env: {},
            args: ["--codex-binary", binary, "--profile", profile],
          })

          const unavailable = () => {
            expect(codexBackend.listing?.(directory)).toBeUndefined()
            expect(codexBackend.existingAvailable?.()).toBe(false)
          }
          for (const value of ["", alias, path.join(directory, "missing"), profile])
            yield* withEnv({ OPENCODE_CODEX_SCOPED_LIST_PATH: value }, () => Effect.sync(unavailable))
          for (const [file, mode, restore] of [
            [list, 0o720, 0o700],
            [binary, 0o702, 0o700],
            [binary, 0o600, 0o700],
            [profile, 0o500, 0o700],
            [profile, 0o750, 0o700],
          ] as const) {
            yield* Effect.promise(() => chmod(file, mode))
            unavailable()
            yield* Effect.promise(() => chmod(file, restore))
          }
          yield* withEnv({ OPENCODE_CODEX_SCOPED_LIST_PATH: undefined }, () =>
            Effect.sync(() => {
              const fallback = codexBackend.listing?.(directory)
              expect(fallback?.command).toEqual([legacy])
              expect(fallback?.env).toBeUndefined()
              expect(fallback?.ignoredNotifications).toEqual(["_auth/status_update", "auth/status_update"])
            }),
          )
        }),
    )
  }))
