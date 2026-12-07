import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Provider } from "@opencode/core/provider"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { connect } from "@opencode/core/session/acp/connection"
import { makeFirstSend } from "@opencode/core/session/acp/first-send"
import { exactTargetKey } from "@opencode/core/session/acp/receipt"
import { RestoreRejection } from "@opencode/core/session/acp/restore-rejection"
import { unmappedTools } from "@opencode/core/session/acp/tool"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Context, Effect, Result } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const command = [process.execPath, path.join(import.meta.dir, "fixture", "acp-first-send-agent.ts")] as const
const approved: AcpBackend.Descriptor = {
  id: "first-send-fixture",
  name: "First-send fixture",
  providerID: Provider.ID.make("first-send-fixture"),
  command,
  connect,
  firstSend: true,
  loadTools: async () => unmappedTools,
  resolve: () => undefined,
  async connectExisting(cwd, client, signal, sessionId) {
    try {
      return await connect(command, cwd, client, signal, { sessionId, exact: true })
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined
      if (cause instanceof Error && "code" in cause && cause.code === -32077)
        throw new RestoreRejection("busy", "Fixture writer is open")
      throw error
    }
  },
}
const unapproved: AcpBackend.Descriptor = {
  ...approved,
  id: "opener-only-fixture",
  providerID: Provider.ID.make("opener-only-fixture"),
  firstSend: undefined,
}
const draft = "  exact fixture draft\nwith a second line  "

const project = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped()
  const directory = tmp.path
  const other = path.join(directory, "other")
  yield* Effect.promise(() => mkdir(other))
  yield* Effect.promise(() =>
    Bun.write(
      path.join(directory, "opencode.json"),
      JSON.stringify({
        experimental: { external_session_restore: true },
        providers: {
          [approved.providerID]: { package: "", models: { fixed: {} } },
          [unapproved.providerID]: { package: "", models: { fixed: {} } },
        },
      }),
    ),
  )
  const mode = (value: { setup?: string; turn?: string; wrapper?: string }) =>
    Effect.promise(() => Bun.write(path.join(directory, "first-send-mode.json"), JSON.stringify(value)))
  const wire = Effect.promise(async () => {
    const file = Bun.file(path.join(directory, "first-send-wire.ndjson"))
    const text = (await file.exists()) ? await file.text() : ""
    return text
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  })
  const start = Effect.gen(function* () {
    const server = yield* serveRoutes(
      {
        database: { path: path.join(directory, "first-send.sqlite") },
        events: { persist: true },
        config: { directory, claude: false },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      [AcpBackend.node.replace(AcpBackend.layer([approved, unapproved]))],
    )
    yield* server.pluginsLoaded(directory)
    const database = Context.get(server.context, Database.Service)
    const service = yield* makeFirstSend.pipe(Effect.provideService(Database.Service, database))
    const locations = Context.get(server.context, LocationServiceMap.Service)
    const at = <A, E, R>(effect: Effect.Effect<A, E, R>, cwd = directory) =>
      effect.pipe(
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(cwd) }))),
        Effect.scoped,
      )
    const fetch: typeof globalThis.fetch = Object.assign(
      (url: URL | RequestInfo, init?: RequestInit) => server.fetch(String(url), init),
      { preconnect: () => {} },
    )
    const client = OpenCode.make({ baseUrl: "http://opencode.local", fetch })
    const open = (id: string, adapter = approved) =>
      Effect.promise(async () => {
        const request = { adapterID: adapter.id, externalSessionID: id }
        const binding = await client.experimental.externalSession.open({ ...request, directory })
        return { ...request, sessionID: Session.ID.make(binding.data.sessionID), text: draft }
      })
    return { service, at, open, client, db: database.db }
  })
  return { directory, other, start, mode, wire }
})

it.live("freezes the draft, fences distinct confirmations across database connections, and sends one text frame", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const first = yield* fixture.start
    const second = yield* fixture.start
    const input = yield* first.open("Fixture:Exact/001 ")
    const otherWrapper = yield* first.open("Fixture:Other")
    const openerOnly = yield* first.open("Fixture:Opener", unapproved)
    const ordinary = yield* Effect.promise(() =>
      first.client.session.create({ location: { directory: fixture.directory } }),
    )
    for (const [request, reason] of [
      [{ ...input, text: "  \n" }, "invalid-draft"],
      [{ ...input, text: "𝒜".repeat(9000) }, "invalid-draft"],
      [{ ...input, text: "\ud800" }, "invalid-draft"],
      [{ ...input, externalSessionID: input.externalSessionID.trim() }, "unavailable"],
      [{ ...input, adapterID: unapproved.id }, "unavailable"],
      [{ ...input, sessionID: Session.ID.make(ordinary.id) }, "unavailable"],
      [openerOnly, "unavailable"],
    ] as const)
      expect(yield* first.at(first.service.review(request)).pipe(Effect.flip)).toMatchObject({ reason })
    expect(yield* first.at(first.service.receipt(input.sessionID), fixture.other).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
    })
    const one = yield* first.at(first.service.review(input))
    const two = yield* second.at(second.service.review(input))
    expect(one).toMatchObject({ ...input, directory: fixture.directory })
    expect(Object.isFrozen(one)).toBe(true)
    for (const invalid of [
      { ...one, sessionID: otherWrapper.sessionID },
      { ...one, text: draft.trim() },
      { ...one, externalSessionID: input.externalSessionID.trim() },
      { ...one, adapterID: unapproved.id },
    ])
      expect(yield* first.at(first.service.confirm(invalid)).pipe(Effect.flip)).toMatchObject({
        reason: "invalid-review",
      })
    expect(yield* first.at(first.service.confirm(one), fixture.other).pipe(Effect.flip)).toMatchObject({
      reason: "invalid-review",
    })
    expect(
      yield* first.db.$client.withTransaction(first.at(first.service.confirm(one))).pipe(Effect.flip),
    ).toMatchObject({ reason: "unavailable" })
    expect(yield* fixture.wire).toHaveLength(6)
    const events = yield* first.db.select().from(EventTable).all()
    yield* fixture.mode({ wrapper: input.sessionID })
    const results = yield* Effect.all(
      [
        first.at(first.service.confirm(one)).pipe(Effect.result),
        second.at(second.service.confirm(two)).pipe(Effect.result),
      ],
      { concurrency: "unbounded" },
    )
    expect(results.filter(Result.isSuccess).map((item) => item.success)).toEqual([
      { status: "acknowledged", stopReason: "end_turn" },
    ])
    expect(results.filter(Result.isFailure).map((item) => item.failure)).toEqual([
      expect.objectContaining({ reason: "slot-unavailable" }),
    ])
    expect(yield* first.at(first.service.confirm(one)).pipe(Effect.flip)).toMatchObject({ reason: "invalid-review" })
    expect(yield* second.at(second.service.receipt(input.sessionID))).toEqual({
      status: "acknowledged",
      stopReason: "end_turn",
    })
    expect(yield* first.db.select().from(EventTable).all()).toEqual(events)
    expect(yield* first.db.select().from(SessionInboxTable).all()).toEqual([])
    expect(yield* first.db.select().from(SessionMessageTable).all()).toEqual([])
    const wire = yield* fixture.wire
    expect(
      wire
        .slice(6)
        .map((item) => item.method)
        .filter(Boolean),
    ).toEqual(["initialize", "session/resume", "session/prompt"])
    expect(wire.filter((item) => item.method === "session/prompt")).toEqual([
      expect.objectContaining({
        params: { sessionId: input.externalSessionID, prompt: [{ type: "text", text: draft }] },
      }),
    ])
    expect(wire.at(-2)).toEqual({ journalAtPrompt: "attempted" })
    expect(wire.at(-1)).toMatchObject({ id: 801, result: { outcome: { outcome: "cancelled" } } })

    const prompt = (id: string) =>
      Effect.tryPromise(() => first.client.session.prompt({ sessionID: id, text: "native fixture", resume: false }))
    expect(yield* prompt(input.sessionID).pipe(Effect.flip)).toMatchObject({ cause: { _tag: "ConflictError" } })
    yield* prompt(ordinary.id)
    expect(yield* first.db.select().from(SessionInboxTable).all()).toHaveLength(1)
    expect(yield* fixture.wire).toEqual(wire)
    yield* Effect.promise(() => first.client.session.remove({ sessionID: input.sessionID }))
    const recreated = yield* first.open(input.externalSessionID)
    expect(recreated.sessionID).not.toBe(input.sessionID)
    expect(yield* first.at(first.service.receipt(recreated.sessionID))).toEqual({
      status: "prior-attempt",
      outcome: "acknowledged",
    })
    expect(yield* first.at(first.service.review(recreated)).pipe(Effect.flip)).toMatchObject({
      reason: "slot-unavailable",
    })
    expect((yield* fixture.wire).slice(wire.length).map((frame) => frame.method)).toEqual([
      "initialize",
      "session/resume",
    ])
  }),
)

it.live("fails closed without both wrapper claims and only reclaims an expired unattempted reservation", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* fixture.start
        const input = yield* server.open("Fixture:Lease")
        const noBinding = yield* server.open("Fixture:Replayed")
        const noMarker = yield* server.open("Fixture:Unmarked")
        yield* server.db.$client.unsafe("UPDATE session_v2 SET external_target = NULL WHERE id = ?", [
          noBinding.sessionID,
        ])
        yield* server.db.$client.unsafe("UPDATE session_v2 SET external_read_only = 0 WHERE id = ?", [
          noMarker.sessionID,
        ])
        for (const item of [noBinding, noMarker]) {
          expect(yield* server.at(server.service.review(item)).pipe(Effect.flip)).toMatchObject({
            reason: "unavailable",
          })
          expect(yield* server.at(server.service.receipt(item.sessionID)).pipe(Effect.flip)).toMatchObject({
            reason: "unavailable",
          })
        }
        const staleReview = yield* server.at(server.service.review(input))
        const target = exactTargetKey({
          directory: fixture.directory,
          backendID: input.adapterID,
          sessionId: input.externalSessionID,
        })
        const key = `acp-first-send-target/v1/${createHash("sha256").update(target).digest("hex")}`
        yield* server.db.$client.unsafe("INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, 0, 0)", [
          key,
          JSON.stringify({ kind: "reserved", owner: "fixture-interrupted", until: Date.now() + 60_000 }),
        ])
        expect(yield* server.at(server.service.receipt(input.sessionID))).toEqual({ status: "reserved" })
        expect(yield* server.at(server.service.confirm(staleReview)).pipe(Effect.flip)).toMatchObject({
          reason: "slot-unavailable",
        })
        expect(yield* server.at(server.service.review(input)).pipe(Effect.flip)).toMatchObject({
          reason: "slot-unavailable",
        })
        yield* server.db.$client.unsafe("UPDATE kv SET value = ? WHERE key = ?", [
          JSON.stringify({ kind: "reserved", owner: "fixture-interrupted", until: 0 }),
          key,
        ])
        return input
      }),
    )
    const server = yield* fixture.start
    expect(yield* server.at(server.service.receipt(saved.sessionID))).toEqual({ status: "not-attempted" })
    expect((yield* fixture.wire).filter((item) => item.method === "session/prompt")).toEqual([])
    const review = yield* server.at(server.service.review(saved))
    yield* fixture.mode({ turn: "invalid", wrapper: saved.sessionID })
    expect(yield* server.at(server.service.confirm(review))).toEqual({ status: "unknown" })
    expect(yield* server.at(server.service.receipt(saved.sessionID))).toEqual({ status: "unknown" })
    expect(yield* server.at(server.service.review(saved)).pipe(Effect.flip)).toMatchObject({
      reason: "slot-unavailable",
    })
    expect((yield* fixture.wire).filter((item) => item.method === "session/prompt")).toHaveLength(1)
  }),
)

it.live("requires a fresh review after refusal and fences a lost reply after restart and wrapper recreation", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* fixture.start
        const input = yield* server.open("Fixture:BusyThenLost ")
        const expectReview = () => server.at(server.service.review(input))
        const sibling = yield* expectReview()
        for (const [setup, reason] of [
          ["busy", "busy"],
          ["unsupported", "unsupported"],
          ["wrong-id", "refused"],
        ] as const) {
          const review = yield* expectReview()
          yield* fixture.mode({ setup, wrapper: input.sessionID })
          expect(yield* server.at(server.service.confirm(review)).pipe(Effect.flip)).toMatchObject({ reason })
          expect(yield* server.at(server.service.receipt(input.sessionID))).toEqual({ status: "not-attempted" })
          expect(yield* server.at(server.service.confirm(review)).pipe(Effect.flip)).toMatchObject({
            reason: "invalid-review",
          })
        }
        expect(yield* server.at(server.service.confirm(sibling)).pipe(Effect.flip)).toMatchObject({
          reason: "slot-unavailable",
        })
        expect((yield* fixture.wire).filter((item) => item.method === "session/prompt")).toEqual([])
        const fresh = yield* expectReview()
        yield* fixture.mode({ turn: "lost", wrapper: input.sessionID })
        expect(yield* server.at(server.service.confirm(fresh))).toEqual({ status: "unknown" })
        expect(yield* server.at(server.service.receipt(input.sessionID))).toEqual({ status: "unknown" })
        return { input, fresh }
      }),
    )
    const server = yield* fixture.start
    expect(yield* server.at(server.service.receipt(saved.input.sessionID))).toEqual({ status: "unknown" })
    expect(yield* server.at(server.service.review(saved.input)).pipe(Effect.flip)).toMatchObject({
      reason: "slot-unavailable",
    })
    expect(yield* server.at(server.service.confirm(saved.fresh)).pipe(Effect.flip)).toMatchObject({
      reason: "invalid-review",
    })
    const wire = yield* fixture.wire
    expect(wire.map((item) => item.method).filter(Boolean)).toEqual([
      "initialize",
      "session/resume", // wrapper verification
      "initialize",
      "session/resume", // busy
      "initialize", // unsupported
      "initialize",
      "session/resume", // wrong ID
      "initialize",
      "session/resume",
      "session/prompt", // dropped response
    ])
    expect(wire.at(-1)).toEqual({ journalAtPrompt: "attempted" })

    yield* Effect.promise(() => server.client.session.remove({ sessionID: saved.input.sessionID }))
    expect(yield* server.at(server.service.receipt(saved.input.sessionID)).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
    })
    const recreated = yield* server.open(saved.input.externalSessionID)
    expect(recreated.sessionID).not.toBe(saved.input.sessionID)
    expect(yield* server.at(server.service.receipt(recreated.sessionID))).toEqual({
      status: "prior-attempt",
      outcome: "unknown",
    })
    expect(yield* server.at(server.service.review(recreated)).pipe(Effect.flip)).toMatchObject({
      reason: "slot-unavailable",
    })
    expect(
      yield* server.at(server.service.confirm({ ...saved.fresh, sessionID: recreated.sessionID })).pipe(Effect.flip),
    ).toMatchObject({ reason: "invalid-review" })
    expect((yield* fixture.wire).slice(wire.length).map((frame) => frame.method)).toEqual([
      "initialize",
      "session/resume",
    ])
    const persisted = yield* server.db.$client.unsafe<{ key: string; value: string }>(
      "SELECT key, value FROM kv WHERE key LIKE 'acp-first-send-target/v1/%'",
    )
    expect(persisted).toHaveLength(1)
    expect(persisted[0]?.key).toMatch(/^acp-first-send-target\/v1\/[a-f0-9]{64}$/)
    expect(JSON.parse(persisted[0]!.value)).toEqual({
      kind: "attempted",
      owner: saved.fresh.reviewID,
      wrapperID: saved.input.sessionID,
    })

    const different = yield* server.open(saved.input.externalSessionID.trimEnd())
    expect(yield* server.at(server.service.receipt(different.sessionID))).toEqual({ status: "not-started" })
    const review = yield* server.at(server.service.review(different))
    yield* fixture.mode({ wrapper: different.sessionID })
    expect(yield* server.at(server.service.confirm(review))).toEqual({ status: "acknowledged", stopReason: "end_turn" })
    expect(
      (yield* fixture.wire).filter((frame) => frame.method === "session/prompt").map((frame) => frame.params.sessionId),
    ).toEqual([saved.input.externalSessionID, different.externalSessionID])

    const ordinary = yield* Effect.promise(() =>
      server.client.session.create({ location: { directory: fixture.directory } }),
    )
    yield* Effect.promise(() => server.client.session.remove({ sessionID: ordinary.id }))
    const gone = yield* Effect.tryPromise(() => server.client.session.get({ sessionID: ordinary.id })).pipe(Effect.flip)
    expect(gone).toMatchObject({ cause: { _tag: "SessionNotFoundError" } })
  }),
)

it.live("fails closed on legacy receipts without attributing orphaned wrapper IDs to a target", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const server = yield* fixture.start
    const known = yield* server.open("Fixture:Legacy")
    const other = yield* server.open("Fixture:Other")
    yield* server.db.$client.unsafe("INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, 0, 0)", [
      `acp-first-send/v1/${known.sessionID}`,
      JSON.stringify({ kind: "attempted", owner: "fixture-legacy" }),
    ])
    expect(yield* server.at(server.service.receipt(known.sessionID)).pipe(Effect.flip)).toMatchObject({
      reason: "legacy-receipt",
    })
    expect(yield* server.at(server.service.review(known)).pipe(Effect.flip)).toMatchObject({ reason: "legacy-receipt" })
    expect(yield* server.at(server.service.receipt(other.sessionID))).toEqual({ status: "not-started" })
    const review = yield* server.at(server.service.review(other))
    yield* Effect.promise(() => server.client.session.remove({ sessionID: known.sessionID }))
    const reborn = yield* server.open(known.externalSessionID)
    expect(yield* server.at(server.service.receipt(reborn.sessionID)).pipe(Effect.flip)).toMatchObject({
      reason: "legacy-receipt",
    })
    expect(yield* server.at(server.service.confirm(review)).pipe(Effect.flip)).toMatchObject({
      reason: "legacy-receipt",
    })
    expect((yield* fixture.wire).map((frame) => frame.method)).toEqual(
      Array.from({ length: 3 }, () => ["initialize", "session/resume"]).flat(),
    )
  }),
)
