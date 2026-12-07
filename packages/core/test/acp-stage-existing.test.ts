import { expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { Database } from "../src/database/database.js"
import { KV } from "../src/kv.js"
import { Location } from "../src/location.js"
import { AbsolutePath } from "../src/schema.js"
import { stageExisting } from "../src/session/acp/stage-existing.js"
import type { Peer } from "../src/session/acp/backend.js"
import { SessionTable } from "../src/session/sql.js"
import { hostEnvironmentLayer } from "./fixture/environment.js"
import { location } from "./fixture/location.js"
import { testEffect } from "./lib/effect.js"
import { LayerNode } from "@opencode/util/effect/layer-node"

const it = testEffect(
  Layer.mergeAll(LayerNode.compile(LayerNode.group([KV.node, Database.node])), hostEnvironmentLayer),
)

const sessionId = "Opaque:Case/Exact "
const ref = (path: string) => location(Location.Ref.make({ directory: AbsolutePath.make(path) }))

it.live("retries a canonical target after verification and closure without projecting a Session", () =>
  Effect.gen(function* () {
    const calls: unknown[] = []
    const backend: Parameters<typeof stageExisting>[0]["backend"] = {
      id: "fixture",
      connectExisting: async (cwd, _client, _signal, sessionId) => {
        calls.push([cwd, sessionId])
        return {
          sessionId,
          image: false,
          closed: new Promise<void>(() => {}),
          close: async () => {
            calls.push("closed")
          },
          cancel: async () => {},
          prompt: async () => {
            throw new Error("Staging cannot prompt")
          },
        } satisfies Peer
      },
    }
    const open = (path: string) =>
      stageExisting({ backend, sessionId }).pipe(Effect.provideService(Location.Service, ref(path)))
    const first = yield* open("/fixture/child/..")
    const second = yield* open("/fixture")
    expect(second).toEqual(first)
    expect(first.target).toEqual({
      directory: AbsolutePath.make("/fixture"),
      workspaceID: undefined,
      backendID: "fixture",
      sessionId,
    })
    expect(calls).toEqual([["/fixture", sessionId], "closed", ["/fixture", sessionId], "closed"])
    const database = yield* Database.Service
    const kv = yield* KV.Service
    expect(yield* database.db.select({ id: SessionTable.id }).from(SessionTable).all()).toEqual([])
    expect((yield* kv.scan({ prefix: "" })).entries).toHaveLength(1)
  }),
)

it.live("a refused verification leaves no receipt and no Session", () =>
  Effect.gen(function* () {
    const result = yield* stageExisting({
      backend: {
        id: "fixture",
        connectExisting: async () => {
          throw new Error("Session is busy")
        },
      },
      sessionId,
    }).pipe(Effect.provideService(Location.Service, ref("/fixture")), Effect.exit)
    if (Exit.isSuccess(result)) throw new Error("Refused verification succeeded")
    expect(Cause.pretty(result.cause)).toContain("Session is busy")
    const database = yield* Database.Service
    const kv = yield* KV.Service
    expect(yield* database.db.select({ id: SessionTable.id }).from(SessionTable).all()).toEqual([])
    expect((yield* kv.scan({ prefix: "acp-existing-receipt/" })).entries).toEqual([])
  }),
)

it.live("failure to close the verification peer does not persist a receipt", () =>
  Effect.gen(function* () {
    const result = yield* stageExisting({
      backend: {
        id: "fixture",
        connectExisting: async () => ({
          sessionId,
          image: false,
          closed: new Promise<void>(() => {}),
          close: async () => {
            throw new Error("Cannot close verification peer")
          },
          cancel: async () => {},
          prompt: async () => {
            throw new Error("Staging cannot prompt")
          },
        }),
      },
      sessionId,
    }).pipe(Effect.provideService(Location.Service, ref("/fixture")), Effect.exit)
    if (Exit.isSuccess(result)) throw new Error("Verification succeeded without closing its peer")
    expect(Cause.pretty(result.cause)).toContain("Cannot close verification peer")
    const kv = yield* KV.Service
    expect((yield* kv.scan({ prefix: "acp-existing-receipt/" })).entries).toEqual([])
  }),
)
