import { and, eq, isNull, sql } from "drizzle-orm"
import { Clock, Data, Effect, Option, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { KVTable } from "../../kv/sql.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import type { SessionSchema } from "../schema.js"
import { SessionTable } from "../sql.js"
import { AcpBackend } from "./backend.js"
import { openExistingPeer, promptExistingOnce, SETUP_MS } from "./peer.js"
import { exactTargetKey } from "./receipt.js"
import { RestoreRejection } from "./restore-rejection.js"

const REVIEW_MS = 120_000
const RESERVATION_MS = SETUP_MS + 15_000
const MAX_REVIEWS = 128
const MAX_DRAFT_BYTES = 32 * 1024

const StopReason = Schema.Literals(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])
const decodeStopReason = Schema.decodeUnknownOption(StopReason)
const State = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reserved"), owner: Schema.String, until: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literals(["released", "attempted"]), owner: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("acknowledged"), owner: Schema.String, stopReason: StopReason }),
])
type State = typeof State.Type
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(State))

type Destination = {
  readonly sessionID: SessionSchema.ID
  readonly adapterID: string
  readonly externalSessionID: string
}

type Draft = Destination & { readonly text: string }

type Review = Draft & {
  readonly reviewID: string
  readonly expiresAt: number
  readonly directory: string
}

export type Receipt =
  | { readonly status: "not-started" | "reserved" | "not-attempted" | "unknown" }
  | { readonly status: "acknowledged"; readonly stopReason: typeof StopReason.Type }

export class FirstSendError extends Data.TaggedError("SessionAcp.FirstSendError")<{
  readonly reason:
    | "invalid-draft"
    | "invalid-review"
    | "unavailable"
    | "review-limit"
    | "slot-unavailable"
    | "setup-failed"
    | RestoreRejection["reason"]
}> {}

const receiptKey = (id: SessionSchema.ID) => `acp-first-send/v1/${id}`

function status(state: State | undefined, now: number): Receipt {
  switch (state?.kind) {
    case undefined:
      return { status: "not-started" }
    case "reserved":
      return { status: state.until > now ? "reserved" : "not-attempted" }
    case "released":
      return { status: "not-attempted" }
    case "attempted":
      // Includes an in-flight call and an interrupted process. Neither is safe to retry.
      return { status: "unknown" }
    case "acknowledged":
      return { status: "acknowledged", stopReason: state.stopReason }
  }
}

const retryable = (receipt: Receipt) => receipt.status === "not-started" || receipt.status === "not-attempted"

const local = Effect.gen(function* () {
  const environment = yield* Environment.Service
  const location = yield* Location.Service
  if (!environment.local || location.workspaceID !== undefined)
    return yield* new FirstSendError({ reason: "unavailable" })
  return {
    directory: LocationServiceMap.canonical(Location.Ref.make({ directory: location.directory })).directory,
    projectID: location.project.id,
  }
})

const approved = Effect.fnUntraced(function* (id: string) {
  const flags = yield* Flag.Service
  const backends = yield* AcpBackend.Service
  if (!(yield* flags.enabled("external_session_restore"))) return yield* new FirstSendError({ reason: "unavailable" })
  const backend = (yield* backends.existing(flags)).find((entry) => entry.id === id)
  if (!backend?.firstSend || !backend.connectExisting) return yield* new FirstSendError({ reason: "unavailable" })
  return backend
})

// Instantiate once per host. Reviews are deliberately not persisted; only the
// one-attempt fence and outcome survive a restart. The caller supplies the
// current Location services for every operation, including status reads.
export const makeFirstSend = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const reviews = new Map<
    string,
    {
      review: Readonly<Review>
      projectID: Effect.Success<typeof local>["projectID"]
      target: string
      previous: string | null
    }
  >()

  const load = Effect.fnUntraced(function* (id: SessionSchema.ID) {
    const scope = yield* local
    const placement = and(
      eq(SessionTable.id, id),
      eq(SessionTable.external_read_only, true),
      eq(SessionTable.directory, scope.directory),
      eq(SessionTable.project_id, scope.projectID),
      isNull(SessionTable.workspace_id),
    )
    const key = receiptKey(id)
    const row = yield* db
      .select({ target: SessionTable.external_target, raw: sql<string | null>`${KVTable.value}` })
      .from(SessionTable)
      .leftJoin(KVTable, eq(KVTable.key, key))
      .where(placement)
      .get()
      .pipe(Effect.orDie, Effect.withTracerEnabled(false))
    if (!row?.target) return yield* new FirstSendError({ reason: "unavailable" })
    const target = row.target
    const state =
      row.raw === null
        ? undefined
        : yield* decodeState(row.raw).pipe(Effect.mapError(() => new FirstSendError({ reason: "unavailable" })))
    // Recheck the marker, binding and placement in the same statement as any
    // reservation or attempt transition. No database lock spans ACP I/O.
    const bound = sql`EXISTS (SELECT 1 FROM ${SessionTable} WHERE ${placement} AND ${SessionTable.external_target} = ${target})`
    return { scope, target, raw: row.raw, key, state, bound }
  })

  const selected = Effect.fnUntraced(function* (destination: Destination) {
    const binding = yield* load(destination.sessionID)
    if (
      !destination.externalSessionID.trim() ||
      binding.target !==
        exactTargetKey({
          directory: binding.scope.directory,
          backendID: destination.adapterID,
          sessionId: destination.externalSessionID,
        })
    )
      return yield* new FirstSendError({ reason: "unavailable" })
    const backend = yield* approved(destination.adapterID)
    return { ...binding, backend }
  })

  const update = (input: Effect.Success<ReturnType<typeof load>>, from: string, to: State, now: number) =>
    db
      .get(
        sql`
      UPDATE ${KVTable} SET value = ${JSON.stringify(to)}, time_updated = ${now}
      WHERE key = ${input.key} AND value = ${from} AND ${input.bound}
      RETURNING key
    `,
      )
      .pipe(Effect.orDie, Effect.withTracerEnabled(false))

  return {
    review: Effect.fnUntraced(function* (input: Draft) {
      if (
        input.text.length > MAX_DRAFT_BYTES ||
        !input.text.trim() ||
        !input.text.isWellFormed() ||
        Buffer.byteLength(input.text) > MAX_DRAFT_BYTES
      )
        return yield* new FirstSendError({ reason: "invalid-draft" })
      const binding = yield* selected(input)
      const now = yield* Clock.currentTimeMillis
      if (!retryable(status(binding.state, now))) return yield* new FirstSendError({ reason: "slot-unavailable" })
      for (const [id, saved] of reviews) if (saved.review.expiresAt <= now) reviews.delete(id)
      if (reviews.size >= MAX_REVIEWS) return yield* new FirstSendError({ reason: "review-limit" })
      const review = Object.freeze({
        reviewID: randomUUID(),
        expiresAt: now + REVIEW_MS,
        sessionID: input.sessionID,
        directory: binding.scope.directory,
        adapterID: input.adapterID,
        externalSessionID: input.externalSessionID,
        text: input.text,
      })
      reviews.set(review.reviewID, {
        review,
        projectID: binding.scope.projectID,
        target: binding.target,
        previous: binding.raw,
      })
      return review
    }),

    confirm: Effect.fnUntraced(function* (input: Draft & { readonly reviewID: string }) {
      // A nested transaction could return from the attempt write and then roll
      // it back after dispatch. Never borrow or bypass a caller's transaction.
      if (Option.isSome(yield* Effect.serviceOption(db.$client.transactionService)))
        return yield* new FirstSendError({ reason: "unavailable" })
      const now = yield* Clock.currentTimeMillis
      const saved = reviews.get(input.reviewID)
      if (!saved || saved.review.expiresAt <= now) {
        reviews.delete(input.reviewID)
        return yield* new FirstSendError({ reason: "invalid-review" })
      }
      const draft = saved.review
      const scope = yield* local
      if (
        draft.sessionID !== input.sessionID ||
        draft.adapterID !== input.adapterID ||
        draft.externalSessionID !== input.externalSessionID ||
        draft.text !== input.text ||
        draft.directory !== scope.directory ||
        saved.projectID !== scope.projectID ||
        !reviews.delete(input.reviewID)
      )
        return yield* new FirstSendError({ reason: "invalid-review" })
      const binding = yield* selected(draft)
      const started = yield* Clock.currentTimeMillis
      if (
        started >= draft.expiresAt ||
        binding.target !== saved.target ||
        binding.raw !== saved.previous ||
        !retryable(status(binding.state, started))
      )
        return yield* new FirstSendError({ reason: "slot-unavailable" })

      const owner = draft.reviewID
      const reservation = JSON.stringify({ kind: "reserved", owner, until: started + RESERVATION_MS } satisfies State)
      const attempted = { kind: "attempted", owner } as const
      const reserve = db
        .get(
          sql`
        INSERT INTO ${KVTable} (key, value, time_created, time_updated)
        SELECT ${binding.key}, ${reservation}, ${started}, ${started}
        WHERE ${binding.bound} AND (${saved.previous} IS NULL OR
          EXISTS (SELECT 1 FROM ${KVTable} WHERE key = ${binding.key} AND value = ${saved.previous}))
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, time_updated = excluded.time_updated
          WHERE ${KVTable}.value = ${saved.previous}
        RETURNING key
      `,
        )
        .pipe(Effect.orDie, Effect.withTracerEnabled(false))
      return yield* Effect.scoped(
        Effect.gen(function* () {
          // Finalizer changes only this reservation, never an attempted slot.
          // A released record changes the CAS value so older reviews cannot retry.
          yield* Effect.acquireRelease(
            reserve.pipe(
              Effect.flatMap((row) => (row ? Effect.void : new FirstSendError({ reason: "slot-unavailable" }))),
            ),
            () =>
              Effect.flatMap(Clock.currentTimeMillis, (time) =>
                update(binding, reservation, { kind: "released", owner }, time),
              ).pipe(Effect.asVoid),
          )
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const peer = yield* Effect.acquireRelease(
                Effect.tryPromise({
                  try: (signal) =>
                    openExistingPeer(
                      binding.backend,
                      { backendID: draft.adapterID, cwd: draft.directory, sessionId: draft.externalSessionID },
                      {
                        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
                        sessionUpdate: () => {},
                      },
                      undefined,
                      signal,
                    ),
                  catch: (cause) =>
                    new FirstSendError({
                      reason: cause instanceof RestoreRejection ? cause.reason : "setup-failed",
                    }),
                }),
                (peer) => Effect.promise(() => peer.close().catch(() => {})),
              )
              if ((yield* approved(draft.adapterID)) !== binding.backend)
                return yield* new FirstSendError({ reason: "unavailable" })
              const marked = yield* db.$client
                .withTransaction(
                  Effect.gen(function* () {
                    // Read the clock after acquiring SQLite's writer lock.
                    const time = yield* Clock.currentTimeMillis
                    if (time >= started + RESERVATION_MS) return false
                    return Boolean(yield* update(binding, reservation, attempted, time))
                  }),
                )
                .pipe(Effect.orDie, Effect.withTracerEnabled(false))
              if (!marked) return yield* new FirstSendError({ reason: "slot-unavailable" })

              // After this commit, any failure (even before bytes hit the wire)
              // is uncertain. Never release or retry this slot.
              const response = yield* Effect.tryPromise(() =>
                promptExistingOnce(peer, [{ type: "text", text: draft.text }]),
              ).pipe(
                Effect.timeoutOption("120 seconds"),
                Effect.catch(() => Effect.succeed(Option.none())),
              )
              const result = Option.getOrUndefined(response)
              const stopReason = decodeStopReason(result?.stopReason)
              if (stopReason._tag === "None") return { status: "unknown" } satisfies Receipt
              const completed = yield* update(
                binding,
                JSON.stringify(attempted),
                { kind: "acknowledged", owner, stopReason: stopReason.value },
                yield* Clock.currentTimeMillis,
              )
              return completed
                ? ({ status: "acknowledged", stopReason: stopReason.value } satisfies Receipt)
                : ({ status: "unknown" } satisfies Receipt)
            }),
          )
        }),
      )
    }),

    receipt: Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const binding = yield* load(sessionID)
      return status(binding.state, yield* Clock.currentTimeMillis)
    }),
  }
})
