import { expect } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { EventTable } from "@opencode/core/event/sql"
import { Flag } from "@opencode/core/flag"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Provider } from "@opencode/core/provider"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { connect } from "@opencode/core/session/acp/connection"
import { makeFirstSend } from "@opencode/core/session/acp/first-send"
import { exactTargetKey, firstSendReceiptKey } from "@opencode/core/session/acp/receipt"
import { RestoreRejection } from "@opencode/core/session/acp/restore-rejection"
import { unmappedTools } from "@opencode/core/session/acp/tool"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Clock, Context, Effect, Result } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { withEnv } from "../../core/test/fixture/env"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const command = [process.execPath, path.join(import.meta.dir, "fixture", "acp-first-send-agent.ts")] as const
const disclosure = "The fixture owns its tool policy. OpenCode cancels requests for approval."
const policyID = "fixture-limited"
const initialPolicy = "fixture launcher and config v1"
const latePolicy = "fixture launcher and config with a last-moment verifier refusal"
const policyFor = (config: string) => ({
  id: policyID,
  revision: createHash("sha256").update(config).digest("hex"),
  disclosure,
})
const policy = policyFor(initialPolicy)
const identity = { id: policy.id, revision: policy.revision }
type Client = Parameters<NonNullable<AcpBackend.Descriptor["connectExisting"]>>[1]
const connectFixture = async (
  cwd: string,
  client: Client,
  signal: AbortSignal,
  sessionId: string,
  resumeOnly?: true,
) => {
  const settings = path.join(cwd, "first-send-mode.json")
  const expectUpdate =
    resumeOnly && existsSync(settings) && JSON.parse(readFileSync(settings, "utf8")).setup === "mode-update"
  const updated = Promise.withResolvers<void>()
  try {
    const peer = await connect(
      command,
      cwd,
      {
        ...client,
        sessionUpdate: (event) => {
          if (event.update.sessionUpdate === "current_mode_update") updated.resolve()
          return client.sessionUpdate(event)
        },
      },
      signal,
      { sessionId, exact: true, resumeOnly },
    )
    if (expectUpdate)
      await Promise.race([
        updated.promise,
        peer.closed.then(() => {
          throw new Error("Update missing")
        }),
      ])
    return peer
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined
    if (cause instanceof Error && "code" in cause && cause.code === -32077)
      throw new RestoreRejection("busy", "Fixture writer is open")
    throw error
  }
}
const approved: AcpBackend.Descriptor = {
  id: "first-send-fixture",
  name: "First-send fixture",
  providerID: Provider.ID.make("first-send-fixture"),
  command,
  connect,
  firstSendPolicy(cwd) {
    const config = readFileSync(path.join(cwd, "fixture-policy"), "utf8")
    if (config === "disabled") return
    return {
      policy: policyFor(config),
      connectExisting: (cwd, client, signal, sessionId) => connectFixture(cwd, client, signal, sessionId, true),
      verify(evidence) {
        if (evidence.mode !== "fixture-limited") return false
        if (config !== latePolicy) return true
        // Make the qualification disappear precisely after the durable mark,
        // using an independent read so this cannot affect the attempt write.
        using db = new Sqlite(path.join(cwd, "first-send.sqlite"), { readonly: true })
        return !db
          .query(
            "SELECT 1 FROM kv WHERE key LIKE 'acp-first-send-target/v1/%' AND json_extract(value, '$.kind') = 'attempted'",
          )
          .get()
      },
    }
  },
  firstSendFlag: "codex_acp_first_send",
  loadTools: async () => unmappedTools,
  resolve: () => undefined,
  connectExisting: connectFixture,
}
const unapproved: AcpBackend.Descriptor = {
  ...approved,
  id: "opener-only-fixture",
  providerID: Provider.ID.make("opener-only-fixture"),
  firstSendPolicy: undefined,
}
const draft = "  exact fixture draft\nwith a second line  "

const projectWithFlags = Effect.fnUntraced(function* (
  firstSend = true,
  adapterSend = true,
  builtins = false,
  multiTurn = false,
) {
  const tmp = yield* tmpdirScoped()
  const directory = tmp.path
  const other = path.join(directory, "other")
  yield* Effect.promise(() => mkdir(other))
  const setPolicy = (value: string) => Effect.promise(() => Bun.write(path.join(directory, "fixture-policy"), value))
  yield* setPolicy(initialPolicy)
  yield* Effect.promise(() =>
    Bun.write(
      path.join(directory, "opencode.json"),
      JSON.stringify({
        plugins: ["-opencode.provider.antigravity"],
        experimental: {
          all_flags: true,
          external_session_restore: true,
          external_session_first_send: firstSend || undefined,
          external_session_multi_turn: multiTurn || undefined,
          codex_acp_first_send: adapterSend || undefined,
          antigravity: builtins,
          codex_acp_restore: builtins,
        },
        providers: {
          [approved.providerID]: { package: "", models: { fixed: {} } },
          [unapproved.providerID]: { package: "", models: { fixed: {} } },
          ...(builtins && { "codex-acp": { package: "" }, antigravity: { package: "" } }),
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
  const start = Effect.fnUntraced(function* (password?: string) {
    const server = yield* serveRoutes(
      {
        password,
        database: { path: path.join(directory, "first-send.sqlite") },
        events: { persist: true },
        config: { directory, claude: false },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      [AcpBackend.node.replace(AcpBackend.layer([approved, unapproved, ...(builtins ? AcpBackend.builtins : [])]))],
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
    const authorization = password ? `Basic ${btoa(`opencode:${password}`)}` : undefined
    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch,
      headers: authorization ? { authorization } : undefined,
    })
    const open = (id: string, adapter = approved) =>
      Effect.promise(async () => {
        const request = { adapterID: adapter.id, externalSessionID: id }
        const binding = await client.experimental.externalSession.open({ ...request, directory })
        return { ...request, sessionID: Session.ID.make(binding.data.sessionID), text: draft }
      })
    return { service, at, open, client, db: database.db, server, authorization }
  })
  return { directory, other, start: start(), startAuthenticated: start("fixture-only"), mode, wire, setPolicy }
})
const project = projectWithFlags()
const multiTurnProject = projectWithFlags(true, true, false, true)

it.live("v2 Turn 1 is available without multi-turn and reply text only crosses the confirm response", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const host = yield* fixture.start
    const { text, ...target } = yield* host.open("Fixture:EphemeralReply")
    const destination = { ...target, directory: fixture.directory }
    const api = host.client.experimental.externalSession
    expect(yield* Effect.promise(() => api.sendCapability(destination))).toEqual({
      canSend: true,
      nextTurn: 1,
      multiTurn: false,
      policy,
    })
    const call = (operation: string, payload: object) =>
      Effect.promise(async () => {
        const response = await host.server.fetch(
          `http://opencode.local/api/experimental/external-session/send-${operation}?${new URLSearchParams({ directory: fixture.directory })}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...target, ...payload }),
          },
        )
        const body = await response.json()
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        return body
      })
    yield* call("capability", {})
    const review = yield* call("review", { text })
    expect(review).toEqual({
      reviewID: expect.any(String),
      attemptID: expect.any(String),
      turn: 1,
      expiresAt: expect.any(Number),
      policy,
    })
    expect(review.attemptID).not.toBe(review.reviewID)
    yield* fixture.mode({ turn: "reply-large", wrapper: target.sessionID })
    const confirmed = yield* call("confirm", {
      text,
      reviewID: review.reviewID,
      attemptID: review.attemptID,
      turn: 1,
      policy: identity,
    })
    const receipt = {
      status: "acknowledged",
      turn: 1,
      attemptID: review.attemptID,
      stopReason: "end_turn",
      multiTurn: false,
    }
    const prefix = "reply:\t赤\n"
    expect(confirmed).toEqual({
      ...receipt,
      replyTruncated: true,
      replyText: prefix + "a".repeat(32 * 1024 - Buffer.byteLength(prefix) - 3),
    })
    expect(yield* call("status", {})).toEqual(receipt)
    expect(yield* Effect.promise(() => api.sendCapability(destination))).toEqual({ canSend: false })
    expect(yield* Effect.promise(() => api.firstSendCapability(destination))).toEqual({ canSend: false })
    expect(yield* Effect.promise(() => api.firstSendStatus(destination))).toEqual({
      status: "acknowledged",
      stopReason: "end_turn",
    })
    const rows = yield* host.db.$client.unsafe<{ value: string }>(
      "SELECT value FROM kv WHERE key LIKE 'acp-first-send-target/v1/%'",
    )
    expect(rows.map(({ value }) => JSON.parse(value))).toEqual([
      {
        kind: "turn-acknowledged",
        owner: expect.any(String),
        wrapperID: target.sessionID,
        attemptID: review.attemptID,
        turn: 1,
        stopReason: "end_turn",
      },
    ])
    expect(JSON.stringify(rows)).not.toContain(review.reviewID)
    expect((yield* fixture.wire).find((frame) => frame.journalAtPrompt)).toEqual({ journalAtPrompt: "turn-attempted" })
  }),
)

it.live("three reviewed turns share the target fence; busy and lost confirms never approve a competing review", () =>
  Effect.gen(function* () {
    const fixture = yield* multiTurnProject
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const host = yield* fixture.start
        const { text, ...target } = yield* host.open("Fixture:ThreeTurns")
        const destination = { ...target, directory: fixture.directory }
        const draft = { ...destination, text }
        const api = host.client.experimental.externalSession
        const capability = Effect.promise(() => api.sendCapability(destination))
        const review = Effect.promise(() => api.sendReview(draft))
        const status = Effect.promise(() => api.sendStatus(destination))
        const confirmation = (reviewed: Effect.Success<typeof review>) => ({
          ...draft,
          turn: reviewed.turn,
          attemptID: reviewed.attemptID,
          reviewID: reviewed.reviewID,
          policy: identity,
        })
        const confirm = (input: ReturnType<typeof confirmation>) => Effect.tryPromise(() => api.sendConfirm(input))
        const reject = (input: ReturnType<typeof confirmation>, reason: string) =>
          confirm(input).pipe(
            Effect.flip,
            Effect.tap((error) => Effect.sync(() => expect(error).toMatchObject({ cause: { reason } }))),
          )
        const acknowledged = (turn: number, attemptID: string) => ({
          status: "acknowledged" as const,
          stopReason: "end_turn" as const,
          multiTurn: true,
          turn,
          attemptID,
        })
        yield* fixture.mode({ wrapper: target.sessionID })
        expect(yield* capability).toEqual({ canSend: true, nextTurn: 1, multiTurn: true, policy })
        const staleFirst = yield* review
        const first = yield* review
        expect(yield* confirm(confirmation(first))).toEqual(acknowledged(1, first.attemptID))
        expect(yield* capability).toEqual({ canSend: true, nextTurn: 2, multiTurn: true, policy })
        expect(yield* Effect.promise(() => api.firstSendCapability(destination))).toEqual({ canSend: false })
        yield* reject(confirmation(staleFirst), "slot-unavailable")
        yield* reject({ ...confirmation(first), turn: 2 }, "invalid-review")
        expect(yield* Effect.tryPromise(() => api.firstSendReview(draft)).pipe(Effect.flip)).toMatchObject({
          cause: { reason: "slot-unavailable" },
        })

        const revoked = yield* host.at(host.service.sendReview(draft))
        const flags = yield* host.at(Flag.Service)
        let checks = 0
        const changing = Flag.Service.of({
          ...flags,
          enabled: (key) =>
            key === "external_session_multi_turn" ? Effect.sync(() => ++checks === 1) : flags.enabled(key),
        })
        expect(
          yield* host
            .at(host.service.sendConfirm(revoked).pipe(Effect.provideService(Flag.Service, changing)))
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "unavailable" })
        expect(checks).toBe(2) // Rechecked after opening the peer, before marking the attempt.
        expect((yield* fixture.wire).filter((frame) => frame.method === "session/prompt")).toHaveLength(1)

        const competing = yield* review
        const busy = yield* review
        yield* fixture.mode({ setup: "busy", wrapper: target.sessionID })
        yield* reject({ ...confirmation(busy), attemptID: competing.attemptID }, "invalid-review")
        yield* reject(confirmation(busy), "busy")
        const prior = { priorTurn: 1, priorStopReason: "end_turn", priorAttemptID: first.attemptID } as const
        expect(yield* status).toEqual({ status: "not-attempted", turn: 2, ...prior })
        expect(yield* Effect.promise(() => api.firstSendStatus(destination))).toEqual({
          status: "acknowledged",
          stopReason: "end_turn",
        })
        expect(yield* capability).toEqual({ canSend: true, nextTurn: 2, multiTurn: true, policy })
        yield* reject(confirmation(competing), "slot-unavailable")

        yield* fixture.mode({ turn: "reply-short", wrapper: target.sessionID })
        const second = yield* review
        expect(yield* confirm(confirmation(second))).toEqual({
          ...acknowledged(2, second.attemptID),
          replyText: "reply:\t赤\n",
        })
        expect(yield* status).toEqual(acknowledged(2, second.attemptID))
        expect(yield* capability).toEqual({ canSend: true, nextTurn: 3, multiTurn: true, policy })
        yield* fixture.mode({ wrapper: target.sessionID })
        const third = yield* review
        expect(yield* confirm(confirmation(third))).toEqual(acknowledged(3, third.attemptID))
        expect(yield* status).toEqual(acknowledged(3, third.attemptID))

        const lost = yield* review
        const foreign = yield* review
        yield* fixture.mode({ turn: "lost", wrapper: target.sessionID })
        const unknown = { status: "unknown", turn: 4, attemptID: lost.attemptID } as const
        expect(yield* confirm(confirmation(lost))).toEqual(unknown)
        expect(yield* status).toEqual(unknown)
        yield* reject(confirmation(foreign), "slot-unavailable")
        expect(yield* capability).toEqual({ canSend: false })
        return { destination, unknown }
      }),
    )
    const restarted = yield* fixture.start
    const api = restarted.client.experimental.externalSession
    expect(yield* Effect.promise(() => api.sendStatus(saved.destination))).toEqual(saved.unknown)
    expect(yield* Effect.promise(() => api.sendCapability(saved.destination))).toEqual({ canSend: false })
    yield* Effect.promise(() => restarted.client.session.remove({ sessionID: saved.destination.sessionID }))
    const recreated = yield* restarted.open(saved.destination.externalSessionID)
    const replacement = { ...saved.destination, sessionID: recreated.sessionID }
    expect(yield* Effect.promise(() => api.sendStatus(replacement))).toEqual({
      status: "prior-attempt",
      turn: 4,
      outcome: "unknown",
    })
    expect(yield* Effect.promise(() => api.sendCapability(replacement))).toEqual({ canSend: false })
    expect((yield* fixture.wire).filter((frame) => frame.method === "session/prompt")).toHaveLength(4)
  }),
)

it.live("a crashed Turn 2 reservation preserves the legacy acknowledgement through expiry and rejects stale CAS", () =>
  Effect.gen(function* () {
    const fixture = yield* multiTurnProject
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const host = yield* fixture.start
        const input = yield* host.open("Fixture:CrashedReservation")
        const binding = host.at
        const first = yield* binding(host.service.review(input))
        yield* fixture.mode({ wrapper: input.sessionID })
        expect(yield* binding(host.service.confirm(first))).toEqual({ status: "acknowledged", stopReason: "end_turn" })
        expect(yield* binding(host.service.sendStatus(input))).toEqual({
          status: "acknowledged",
          turn: 1,
          stopReason: "end_turn",
          multiTurn: true,
        })
        const stale = yield* binding(host.service.sendReview(input))
        const key = firstSendReceiptKey(
          exactTargetKey({
            directory: fixture.directory,
            backendID: input.adapterID,
            sessionId: input.externalSessionID,
          }),
        )
        const live = yield* Clock.Clock
        let time = live.currentTimeMillisUnsafe()
        const clock: Clock.Clock = Object.assign(Object.create(live), {
          currentTimeMillis: Effect.sync(() => time),
          currentTimeMillisUnsafe: () => time,
        })
        const reservation = {
          kind: "turn-reserved",
          owner: crypto.randomUUID(),
          wrapperID: input.sessionID,
          attemptID: crypto.randomUUID(),
          turn: 2,
          until: time + 10,
          prior: { wrapperID: input.sessionID, turn: 1, stopReason: "end_turn" },
        }
        // Seed the exact durable state left behind if a process dies before the release finalizer.
        yield* host.db.$client.unsafe("UPDATE kv SET value = ? WHERE key = ?", [JSON.stringify(reservation), key])
        const status = binding(host.service.sendStatus(input)).pipe(Effect.provideService(Clock.Clock, clock))
        expect(yield* status).toEqual({
          status: "reserved",
          turn: 2,
          attemptID: reservation.attemptID,
          priorTurn: 1,
          priorStopReason: "end_turn",
        })
        time = reservation.until
        expect(yield* status).toEqual({ status: "not-attempted", turn: 2, priorTurn: 1, priorStopReason: "end_turn" })
        expect(
          yield* binding(host.service.sendConfirm(stale)).pipe(Effect.provideService(Clock.Clock, clock), Effect.flip),
        ).toMatchObject({ reason: "slot-unavailable" })
        return { input, key, clock }
      }),
    )
    const host = yield* fixture.start
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      host.at(effect).pipe(Effect.provideService(Clock.Clock, saved.clock))
    expect(yield* run(host.service.sendCapability(saved.input))).toEqual({
      canSend: true,
      nextTurn: 2,
      multiTurn: true,
      policy,
    })
    yield* Effect.promise(() => host.client.session.remove({ sessionID: saved.input.sessionID }))
    const recreated = yield* host.open(saved.input.externalSessionID)
    expect(yield* run(host.service.sendStatus(recreated))).toEqual({
      status: "prior-attempt",
      turn: 1,
      outcome: "acknowledged",
    })
    expect(yield* run(host.service.sendCapability(recreated))).toEqual({ canSend: false })
    yield* host.db.$client.unsafe("UPDATE kv SET value = ? WHERE key = ?", ["{bad-json", saved.key])
    expect(yield* run(host.service.sendReview(recreated)).pipe(Effect.flip)).toMatchObject({ reason: "unavailable" })
    expect((yield* fixture.wire).filter((frame) => frame.method === "session/prompt")).toHaveLength(1)
  }),
)

const localTest = process.platform === "win32" ? it.live.skip : it.live
localTest("keeps built-in first-send refused with server flags enabled and both restore descriptors available", () =>
  Effect.gen(function* () {
    const fixture = yield* projectWithFlags(true, true, true)
    const fake = path.join(fixture.directory, "agy")
    const spawned = path.join(fixture.directory, "unexpected-launch")
    yield* Effect.promise(() => writeFile(fake, `#!/bin/sh\n: > "${spawned}"\nexit 1\n`, { mode: 0o700 }))
    yield* withEnv(
      { PATH: `${fixture.directory}${path.delimiter}${process.env.PATH}`, OPENCODE_CODEX_ACP_PATH: fake },
      () =>
        Effect.gen(function* () {
          const host = yield* fixture.start
          const api = host.client.experimental.externalSession
          const wrapper = yield* host.open("Fixture:MockBinding")
          const catalog = yield* Effect.promise(() => api.catalog({ directory: fixture.directory }))
          for (const adapterID of ["codex-acp", "antigravity"]) {
            expect(catalog.data.adapters.some((entry) => entry.id === adapterID)).toBe(true)
            const input = { ...wrapper, directory: fixture.directory, adapterID }
            yield* host.db.$client.unsafe("UPDATE session_v2 SET external_target = ? WHERE id = ?", [
              exactTargetKey({
                directory: fixture.directory,
                backendID: adapterID,
                sessionId: input.externalSessionID,
              }),
              input.sessionID,
            ])
            expect(yield* Effect.promise(() => api.firstSendCapability(input))).toEqual({ canSend: false })
            expect(yield* Effect.tryPromise(() => api.firstSendReview(input)).pipe(Effect.flip)).toMatchObject({
              cause: { _tag: "ExternalFirstSendUnavailableError" },
            })
          }
          expect(yield* Effect.promise(() => Bun.file(spawned).exists())).toBe(false)
          expect((yield* fixture.wire).map((frame) => frame.method)).toEqual(["initialize", "session/resume"])
        }),
    )
  }),
)

it.live("the SDK writer refuses a last-moment policy failure but never releases a committed attempt", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const host = yield* fixture.start
    const input = yield* host.open("Fixture:LateFence")
    yield* fixture.setPolicy(latePolicy)
    const api = host.client.experimental.externalSession
    const destination = { ...input, directory: fixture.directory }
    const review = yield* Effect.promise(() => api.firstSendReview(destination))
    const confirmation = {
      ...destination,
      reviewID: review.reviewID,
      policy: { id: review.policy.id, revision: review.policy.revision },
    }
    expect(yield* Effect.promise(() => api.firstSendConfirm(confirmation))).toEqual({ status: "unknown" })
    expect(yield* Effect.promise(() => api.firstSendStatus(destination))).toEqual({ status: "unknown" })
    const wire = yield* fixture.wire
    expect(wire.map((frame) => frame.method)).toEqual(["initialize", "session/resume", "initialize", "session/resume"])
    yield* fixture.setPolicy(initialPolicy)
    expect(yield* Effect.tryPromise(() => api.firstSendReview(destination)).pipe(Effect.flip)).toMatchObject({
      cause: { reason: "slot-unavailable" },
    })
    expect(yield* fixture.wire).toEqual(wire)
  }),
)

it.live("only exposes first-send HTTP capability for a gated, exact, approved wrapper", () =>
  Effect.gen(function* () {
    for (const [shared, adapter] of [
      [false, true],
      [true, false],
      [true, true],
    ]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* projectWithFlags(shared, adapter)
          const host = yield* fixture.start
          const input = yield* host.open("Fixture:Gates ")
          const opener = yield* host.open("Fixture:Unapproved", unapproved)
          const api = host.client.experimental.externalSession
          const capability = (item: typeof input) =>
            Effect.promise(() =>
              api.firstSendCapability({
                directory: fixture.directory,
                sessionID: item.sessionID,
                adapterID: item.adapterID,
                externalSessionID: item.externalSessionID,
              }),
            )
          expect(yield* capability(input)).toEqual(shared && adapter ? { canSend: true, policy } : { canSend: false })
          expect(yield* Effect.promise(() => api.sendCapability({ ...input, directory: fixture.directory }))).toEqual(
            shared && adapter ? { canSend: true, nextTurn: 1, multiTurn: false, policy } : { canSend: false },
          )
          expect(yield* capability(opener)).toEqual({ canSend: false })
          expect(yield* capability({ ...input, externalSessionID: input.externalSessionID.trimEnd() })).toEqual({
            canSend: false,
          })
          if (!shared || !adapter)
            expect(
              yield* Effect.tryPromise(() => api.firstSendReview({ directory: fixture.directory, ...input })).pipe(
                Effect.flip,
              ),
            ).toMatchObject({ cause: { _tag: "ExternalFirstSendUnavailableError" } })
          yield* host.db.$client.unsafe("UPDATE session_v2 SET external_target = NULL WHERE id = ?", [input.sessionID])
          expect(yield* capability(input)).toEqual({ canSend: false })
          yield* host.db.$client.unsafe(
            "UPDATE session_v2 SET external_target = ?, external_read_only = 0 WHERE id = ?",
            [
              exactTargetKey({
                directory: fixture.directory,
                backendID: input.adapterID,
                sessionId: input.externalSessionID,
              }),
              input.sessionID,
            ],
          )
          expect(yield* capability(input)).toEqual({ canSend: false })
          expect((yield* fixture.wire).map((frame) => frame.method)).toEqual([
            "initialize",
            "session/resume",
            "initialize",
            "session/resume",
          ])
        }),
      )
    }
  }),
)

it.live("serves exact first-send confirmation and durable recovery through authenticated HTTP routes", () =>
  Effect.gen(function* () {
    const fixture = yield* project
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const host = yield* fixture.startAuthenticated
        const input = yield* host.open("Fixture:HTTP/Exact ")
        const { text, ...target } = input
        const lost = yield* host.open("Fixture:HTTP/Lost ")
        const { text: lostText, ...lostTarget } = lost
        const live = yield* Clock.Clock
        let time = live.currentTimeMillisUnsafe()
        const clock: Clock.Clock = Object.assign(Object.create(live), {
          currentTimeMillis: Effect.sync(() => time),
          currentTimeMillisUnsafe: () => time,
        })
        const requestContext = Context.make(Clock.Clock, clock)
        const listener = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: (request) => host.server.handler(request, requestContext),
            }),
          ),
          (listener) => Effect.promise(() => listener.stop(true)),
        )
        const call = (
          method: "review" | "confirm" | "status" | "capability",
          payload: object,
          options?: { directory?: string; extra?: string; origin?: string; auth?: string },
        ) =>
          Effect.promise(async () => {
            const url = new URL(`/api/experimental/external-session/first-send-${method}`, listener.url)
            url.searchParams.set("directory", options?.directory ?? fixture.directory)
            const response = await fetch(`${url}${options?.extra ?? ""}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: options?.auth ?? host.authorization!,
                ...(options?.origin ? { origin: options.origin } : {}),
              },
              body: JSON.stringify(payload),
            })
            return {
              status: response.status,
              body: await response.json(),
              cache: response.headers.get("cache-control"),
            }
          })
        const review = (item: typeof input) =>
          Effect.gen(function* () {
            const response = yield* call("review", item)
            expect(response).toEqual({
              status: 200,
              cache: "no-store",
              body: { reviewID: expect.any(String), expiresAt: expect.any(Number), policy },
            })
            return { ...item, reviewID: response.body.reviewID as string, policy: identity }
          })
        const expectStatus = (target: object, body: object) =>
          call("status", target).pipe(
            Effect.tap((response) =>
              Effect.sync(() => expect(response).toEqual({ status: 200, cache: "no-store", body })),
            ),
          )

        for (const [method, payload] of [
          ["capability", target],
          ["status", target],
          ["review", input],
          ["confirm", { ...input, reviewID: crypto.randomUUID(), policy: identity }],
        ] as const) {
          expect(yield* call(method, payload, { auth: "" })).toMatchObject({ status: 401 })
          expect(yield* call(method, payload, { auth: "Basic invalid" })).toMatchObject({ status: 401 })
          expect(yield* call(method, payload, { origin: "https://wrong.invalid" })).toMatchObject({ status: 403 })
        }
        for (const [operation, input] of [
          ["pending", { ...target, attemptID: crypto.randomUUID() }],
          ["reply", { ...target, attemptID: crypto.randomUUID(), requestID: crypto.randomUUID(), decision: "deny" }],
        ] as const) {
          const url = new URL(`/api/experimental/external-session/send-approval-${operation}`, listener.url)
          url.searchParams.set("directory", fixture.directory)
          for (const [credentials, status] of [
            [{ authorization: "Basic invalid" }, 401],
            [{ authorization: host.authorization!, origin: "https://wrong.invalid" }, 403],
            [{ authorization: host.authorization! }, 200],
          ] as const) {
            const result = yield* Effect.promise(() =>
              fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", ...credentials },
                body: JSON.stringify(input),
              }),
            )
            expect(result.status).toBe(status)
            expect(result.headers.get("cache-control")).toBe("no-store")
            yield* Effect.promise(() => result.body?.cancel() ?? Promise.resolve())
          }
        }
        expect(yield* call("capability", target, { origin: listener.url.origin })).toMatchObject({
          status: 200,
          body: { canSend: true, policy },
        })
        expect(yield* call("review", input, { directory: "relative" })).toMatchObject({ status: 400 })
        expect(yield* call("review", input, { extra: "&directory=%2F" })).toMatchObject({ status: 400 })
        expect(yield* call("review", input, { extra: "&workspaceID=wrk_fixture" })).toMatchObject({ status: 404 })
        expect(yield* call("review", { ...input, callerID: "forged" })).toMatchObject({
          status: 400,
          body: { message: "Invalid external first-send payload." },
        })
        expect(yield* call("confirm", { ...input, confirm: true })).toMatchObject({ status: 400 })
        expect(yield* call("review", { ...input, text: "𝒜".repeat(9000) })).toMatchObject({
          status: 409,
          body: { reason: "invalid-draft" },
        })
        yield* expectStatus(target, { status: "not-started" })
        const expiring = yield* call("review", input)
        expect(expiring.body.expiresAt).toBe(time + 120_000)
        time = expiring.body.expiresAt
        expect(yield* call("confirm", { ...input, reviewID: expiring.body.reviewID, policy: identity })).toMatchObject({
          status: 409,
          body: { reason: "invalid-review" },
        })
        const busy = yield* review(input)
        const { policy: _echo, ...legacy } = busy
        expect(yield* call("confirm", legacy)).toMatchObject({ status: 400 })
        expect(yield* call("confirm", { ...busy, policy })).toMatchObject({ status: 400 })
        for (const [payload, options] of [
          [{ ...busy, text: text.trim() }, undefined],
          [{ ...busy, externalSessionID: target.externalSessionID.trimEnd() }, undefined],
          [{ ...busy, sessionID: lost.sessionID }, undefined],
          [{ ...busy, policy: { ...identity, id: "unreviewed" } }, undefined],
          [{ ...busy, policy: { ...identity, revision: "0".repeat(64) } }, undefined],
          [busy, { directory: fixture.other }],
        ] as const)
          expect(yield* call("confirm", payload, options)).toMatchObject({
            status: 409,
            body: { reason: "invalid-review" },
          })
        expect((yield* fixture.wire).map((frame) => frame.method)).toEqual([
          "initialize",
          "session/resume",
          "initialize",
          "session/resume",
        ])

        yield* fixture.mode({ setup: "busy", wrapper: input.sessionID })
        expect(yield* call("confirm", busy)).toMatchObject({ status: 409, body: { reason: "busy" } })
        yield* expectStatus(target, { status: "not-attempted" })
        expect(yield* call("confirm", busy)).toMatchObject({ status: 409, body: { reason: "invalid-review" } })
        const failedSetup = yield* review(input)
        yield* fixture.mode({ setup: "error", wrapper: input.sessionID })
        expect(yield* call("confirm", failedSetup)).toMatchObject({ status: 409, body: { reason: "setup-failed" } })
        yield* expectStatus(target, { status: "not-attempted" })
        expect((yield* fixture.wire).filter((frame) => frame.method === "session/prompt")).toEqual([])

        const beforeDrift = yield* fixture.wire
        const stale = yield* review(input)
        yield* fixture.setPolicy("fixture launcher and config v2")
        expect(yield* call("capability", target)).toMatchObject({
          body: { canSend: true, policy: policyFor("fixture launcher and config v2") },
        })
        expect(yield* call("confirm", stale)).toMatchObject({ status: 409, body: { reason: "policy-changed" } })
        yield* fixture.setPolicy(initialPolicy)
        const removed = yield* review(input)
        yield* fixture.setPolicy("disabled")
        expect(yield* call("capability", target)).toMatchObject({ body: { canSend: false } })
        expect(yield* call("review", input)).toMatchObject({ status: 404 })
        expect(yield* call("confirm", removed)).toMatchObject({ status: 409, body: { reason: "policy-changed" } })
        expect(yield* fixture.wire).toEqual(beforeDrift)

        yield* fixture.setPolicy(initialPolicy)
        const loadOnly = yield* review(input)
        yield* fixture.mode({ setup: "load-only", wrapper: input.sessionID })
        expect(yield* call("confirm", loadOnly)).toMatchObject({ status: 409, body: { reason: "unsupported" } })
        expect((yield* fixture.wire).slice(beforeDrift.length).map((frame) => frame.method)).toEqual(["initialize"])
        for (const setup of [
          "missing-mode",
          "duplicate-mode",
          "contradictory-mode",
          "unlisted-mode",
          "wrong-mode",
          "mode-update",
          "config-update",
          "revision-during-resume",
        ]) {
          const pending = yield* review(input)
          yield* fixture.mode({ setup, wrapper: input.sessionID })
          expect(yield* call("confirm", pending)).toMatchObject({
            status: 409,
            body: { reason: setup === "revision-during-resume" ? "policy-changed" : "policy-unverified" },
          })
          yield* expectStatus(target, { status: "not-attempted" })
        }
        expect((yield* fixture.wire).slice(beforeDrift.length + 1).map((frame) => frame.method)).toEqual(
          Array.from({ length: 8 }, () => ["initialize", "session/resume"]).flat(),
        )
        yield* fixture.setPolicy(initialPolicy)

        const fresh = yield* review(input)
        yield* fixture.mode({ wrapper: input.sessionID })
        const race = yield* Effect.all([call("confirm", fresh), call("confirm", fresh)], { concurrency: "unbounded" })
        expect(race.map((reply) => reply.status).sort()).toEqual([200, 409])
        expect(race.find((reply) => reply.status === 409)?.body).toMatchObject({ reason: "invalid-review" })
        yield* expectStatus(target, { status: "acknowledged", stopReason: "end_turn" })
        const native = yield* Effect.tryPromise(() =>
          host.client.session.prompt({ sessionID: target.sessionID, text: "native fixture", resume: false }),
        ).pipe(Effect.flip)
        expect(native).toMatchObject({ cause: { _tag: "ConflictError" } })
        const get = yield* Effect.promise(() => host.client.session.get({ sessionID: target.sessionID }))
        const list = yield* Effect.promise(() => host.client.session.list({ directory: fixture.directory }))
        expect(get.experimental).toEqual({ readOnly: true })
        expect(list.data.find((item) => item.id === target.sessionID)?.experimental).toEqual({ readOnly: true })
        for (const secret of [target.externalSessionID, text, fresh.reviewID, "acknowledged"])
          expect(JSON.stringify([get, list])).not.toContain(secret)
        expect(yield* host.db.select().from(SessionInboxTable).all()).toEqual([])
        expect(yield* host.db.select().from(SessionMessageTable).all()).toEqual([])

        const uncertain = yield* review(lost)
        yield* fixture.mode({ turn: "lost", wrapper: lost.sessionID })
        expect(yield* call("confirm", uncertain)).toMatchObject({ status: 200, body: { status: "unknown" } })
        yield* expectStatus(lostTarget, { status: "unknown" })
        expect(yield* call("capability", lostTarget)).toMatchObject({ body: { canSend: false } })
        expect(yield* call("review", lost)).toMatchObject({ status: 409, body: { reason: "slot-unavailable" } })
        expect(yield* call("confirm", uncertain)).toMatchObject({ status: 409, body: { reason: "invalid-review" } })
        expect(
          (yield* fixture.wire).filter((frame) => frame.method === "session/prompt").map((frame) => frame.params),
        ).toEqual([
          { sessionId: target.externalSessionID, prompt: [{ type: "text", text }] },
          { sessionId: lostTarget.externalSessionID, prompt: [{ type: "text", text: lostText }] },
        ])
        return lostTarget
      }),
    )
    const restarted = yield* fixture.startAuthenticated
    const api = restarted.client.experimental.externalSession
    expect(yield* Effect.promise(() => api.firstSendStatus({ ...saved, directory: fixture.directory }))).toEqual({
      status: "unknown",
    })
    yield* Effect.promise(() => restarted.client.session.remove({ sessionID: saved.sessionID }))
    yield* fixture.mode({})
    const { text, ...recreated } = yield* restarted.open(saved.externalSessionID)
    expect(recreated.sessionID).not.toBe(saved.sessionID)
    expect(yield* Effect.promise(() => api.firstSendStatus({ ...recreated, directory: fixture.directory }))).toEqual({
      status: "prior-attempt",
      outcome: "unknown",
    })
    expect(
      yield* Effect.tryPromise(() => api.firstSendReview({ ...recreated, text, directory: fixture.directory })).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ cause: { reason: "slot-unavailable" } })
    const wire = yield* fixture.wire
    expect(wire.filter((frame) => frame.method === "session/prompt")).toHaveLength(2)
    expect(
      wire
        .filter((frame) => frame.method)
        .every((frame) => ["initialize", "session/resume", "session/prompt"].includes(frame.method)),
    ).toBe(true)
  }),
)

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
        const v2 = yield* Effect.promise(() =>
          server.client.experimental.externalSession.sendStatus({ ...input, directory: fixture.directory }),
        )
        expect(v2).toMatchObject({ status: "reserved", turn: 1, attemptID: expect.stringMatching(/^[0-9a-f-]{36}$/) })
        if (v2.status === "reserved") expect(v2.attemptID).not.toBe("fixture-interrupted")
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
      owner: expect.any(String),
      wrapperID: saved.input.sessionID,
    })
    expect(persisted[0]!.value).not.toContain(saved.fresh.reviewID)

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
