import { and, eq, isNull, sql } from "drizzle-orm"
import { Clock, Data, Effect, Option, Schema } from "effect"
import { HarnessPolicy, type HarnessPolicyIdentity } from "@opencode/schema/harness-policy"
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
import { resumePolicy } from "./policy-evidence.js"
import { exactTargetKey, firstSendReceiptKey } from "./receipt.js"
import { RestoreRejection } from "./restore-rejection.js"

const REVIEW_MS = 120_000
const RESERVATION_MS = SETUP_MS + 15_000
const MAX_REVIEWS = 128
const MAX_DRAFT_BYTES = 32 * 1024

const StopReason = Schema.Literals(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])
const decodeStopReason = Schema.decodeUnknownOption(StopReason)
const State = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reserved"), owner: Schema.String, until: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("released"), owner: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("attempted"), owner: Schema.String, wrapperID: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("acknowledged"),
    owner: Schema.String,
    wrapperID: Schema.String,
    stopReason: StopReason,
  }),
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
  readonly policy: typeof HarnessPolicy.Type
}

type Confirmation = Draft & { readonly reviewID: string; readonly policy: typeof HarnessPolicyIdentity.Type }

export type Receipt =
  | { readonly status: "not-started" | "reserved" | "not-attempted" | "unknown" }
  | { readonly status: "acknowledged"; readonly stopReason: typeof StopReason.Type }
  | { readonly status: "prior-attempt"; readonly outcome: "unknown" | "acknowledged" }

export class FirstSendError extends Data.TaggedError("SessionAcp.FirstSendError")<{
  readonly reason:
    | "invalid-draft"
    | "invalid-review"
    | "unavailable"
    | "review-limit"
    | "slot-unavailable"
    | "legacy-receipt"
    | "setup-failed"
    | "policy-changed"
    | "policy-unverified"
    | RestoreRejection["reason"]
}> {}

const legacyPrefix = "acp-first-send/v1/"
// The previous internal build wrote only wrapper IDs. A surviving wrapper
// limits the ambiguity to its bound target; an orphan cannot be attributed.
// Do not silently reset either case or rewrite speculative identity data.
const noLegacyReceipt = (target: string) => sql`NOT EXISTS (
  SELECT 1 FROM ${KVTable} AS legacy
  LEFT JOIN ${SessionTable} AS former ON former.id = substr(legacy.key, ${legacyPrefix.length + 1})
  WHERE legacy.key GLOB ${`${legacyPrefix}*`}
    AND (former.external_target IS NULL OR former.external_target = ${target})
)`

function status(state: State | undefined, now: number, wrapperID: SessionSchema.ID): Receipt {
  switch (state?.kind) {
    case undefined:
      return { status: "not-started" }
    case "reserved":
      return { status: state.until > now ? "reserved" : "not-attempted" }
    case "released":
      return { status: "not-attempted" }
    case "attempted":
      // Includes an in-flight call and an interrupted process. Neither is safe to retry.
      return state.wrapperID === wrapperID ? { status: "unknown" } : { status: "prior-attempt", outcome: "unknown" }
    case "acknowledged":
      return state.wrapperID === wrapperID
        ? { status: "acknowledged", stopReason: state.stopReason }
        : { status: "prior-attempt", outcome: "acknowledged" }
  }
}

const retryable = (receipt: Receipt) => receipt.status === "not-started" || receipt.status === "not-attempted"
const decodePolicy = Schema.decodeUnknownOption(HarnessPolicy)
const sameIdentity = (left: typeof HarnessPolicyIdentity.Type, right: typeof HarnessPolicyIdentity.Type) =>
  left.id === right.id && left.revision === right.revision

function qualification(backend: AcpBackend.ExistingDescriptor, directory: string, cachedOnly?: true) {
  try {
    const current = backend.firstSendPolicy?.(directory, { cachedOnly })
    if (!current || typeof current.verify !== "function" || typeof current.connectExisting !== "function") return
    const policy = decodePolicy(current.policy, { onExcessProperty: "error" })
    if (Option.isNone(policy)) return
    return { verify: current.verify, connectExisting: current.connectExisting, policy: Object.freeze(policy.value) }
  } catch {
    return
  }
}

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
  if (!(yield* flags.enabled("external_session_first_send")) || !(yield* flags.enabled("external_session_restore")))
    return yield* new FirstSendError({ reason: "unavailable" })
  const backend = (yield* backends.existing(flags)).find((entry) => entry.id === id)
  if (!backend?.firstSendPolicy || !(backend.verifyRead || backend.connectExisting))
    return yield* new FirstSendError({ reason: "unavailable" })
  if (backend.firstSendFlag && !(yield* flags.enabled(backend.firstSendFlag)))
    return yield* new FirstSendError({ reason: "unavailable" })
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
    const row = yield* db
      .select({ target: SessionTable.external_target })
      .from(SessionTable)
      .where(placement)
      .get()
      .pipe(Effect.orDie, Effect.withTracerEnabled(false))
    if (!row?.target) return yield* new FirstSendError({ reason: "unavailable" })
    const target = row.target
    const key = firstSendReceiptKey(target)
    const bound = sql`EXISTS (SELECT 1 FROM ${SessionTable} WHERE ${placement} AND ${SessionTable.external_target} = ${target})`
    const legacyClear = noLegacyReceipt(target)
    const receipt = yield* db
      .get<{ raw: string | null; legacy: number }>(
        sql`
      SELECT (SELECT value FROM ${KVTable} WHERE key = ${key}) AS raw, NOT ${legacyClear} AS legacy
      WHERE ${bound}
    `,
      )
      .pipe(Effect.orDie, Effect.withTracerEnabled(false))
    if (!receipt) return yield* new FirstSendError({ reason: "unavailable" })
    if (receipt.legacy) return yield* new FirstSendError({ reason: "legacy-receipt" })
    const state =
      receipt.raw === null
        ? undefined
        : yield* decodeState(receipt.raw).pipe(Effect.mapError(() => new FirstSendError({ reason: "unavailable" })))
    return { scope, target, raw: receipt.raw, key, state, bound, legacyClear }
  })

  const selected = Effect.fnUntraced(function* (destination: Destination) {
    const binding = yield* load(destination.sessionID)
    if (
      !destination.externalSessionID.trim() ||
      !destination.externalSessionID.isWellFormed() ||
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

  // Only the transition that grants dispatch requires the original wrapper to
  // still be bound. Release and acknowledgement settle the target's own CAS
  // slot even if the wrapper was deleted while the peer was open.
  const update = (input: Effect.Success<ReturnType<typeof load>>, from: string, to: State, now: number) =>
    db
      .get(
        sql`
      UPDATE ${KVTable} SET value = ${JSON.stringify(to)}, time_updated = ${now}
      WHERE key = ${input.key} AND value = ${from}
        ${to.kind === "attempted" ? sql`AND ${input.bound} AND ${input.legacyClear}` : sql.empty()}
      RETURNING key
    `,
      )
      .pipe(Effect.orDie, Effect.withTracerEnabled(false))

  const selectedReceipt = Effect.fnUntraced(function* (destination: Destination) {
    const binding = yield* selected(destination)
    return status(binding.state, yield* Clock.currentTimeMillis, destination.sessionID)
  })

  return {
    capability: Effect.fnUntraced(function* (destination: Destination) {
      const binding = yield* selected(destination)
      const now = yield* Clock.currentTimeMillis
      const current = qualification(binding.backend, binding.scope.directory)
      return current && retryable(status(binding.state, now, destination.sessionID))
        ? { canSend: true as const, policy: current.policy }
        : { canSend: false as const }
    }),
    selectedReceipt,
    review: Effect.fnUntraced(function* (input: Draft) {
      if (
        input.text.length > MAX_DRAFT_BYTES ||
        !input.text.trim() ||
        !input.text.isWellFormed() ||
        Buffer.byteLength(input.text) > MAX_DRAFT_BYTES
      )
        return yield* new FirstSendError({ reason: "invalid-draft" })
      const binding = yield* selected(input)
      const current = qualification(binding.backend, binding.scope.directory)
      if (!current) return yield* new FirstSendError({ reason: "unavailable" })
      const now = yield* Clock.currentTimeMillis
      if (!retryable(status(binding.state, now, input.sessionID)))
        return yield* new FirstSendError({ reason: "slot-unavailable" })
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
        policy: current.policy,
      })
      reviews.set(review.reviewID, {
        review,
        projectID: binding.scope.projectID,
        target: binding.target,
        previous: binding.raw,
      })
      return review
    }),

    confirm: Effect.fnUntraced(function* (input: Confirmation) {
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
        !input.policy ||
        !sameIdentity(input.policy, draft.policy) ||
        draft.directory !== scope.directory ||
        saved.projectID !== scope.projectID ||
        !reviews.delete(input.reviewID)
      )
        return yield* new FirstSendError({ reason: "invalid-review" })
      const binding = yield* selected(draft)
      const reviewedPolicy = (cachedOnly?: true) => {
        const current = qualification(binding.backend, draft.directory, cachedOnly)
        if (
          current &&
          sameIdentity(current.policy, draft.policy) &&
          current.policy.disclosure === draft.policy.disclosure
        )
          return current
      }
      if (!reviewedPolicy()) return yield* new FirstSendError({ reason: "policy-changed" })
      const started = yield* Clock.currentTimeMillis
      if (
        started >= draft.expiresAt ||
        binding.target !== saved.target ||
        binding.raw !== saved.previous ||
        !retryable(status(binding.state, started, draft.sessionID))
      )
        return yield* new FirstSendError({ reason: "slot-unavailable" })

      const owner = draft.reviewID
      const reservation = JSON.stringify({ kind: "reserved", owner, until: started + RESERVATION_MS } satisfies State)
      const attempted = { kind: "attempted", owner, wrapperID: draft.sessionID } as const
      const reserve = db
        .get(
          sql`
        INSERT INTO ${KVTable} (key, value, time_created, time_updated)
        SELECT ${binding.key}, ${reservation}, ${started}, ${started}
        WHERE ${binding.bound} AND ${binding.legacyClear} AND (${saved.previous} IS NULL OR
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
              const launch = reviewedPolicy()
              if (!launch) return yield* new FirstSendError({ reason: "policy-changed" })
              const peer = yield* Effect.acquireRelease(
                Effect.tryPromise({
                  try: (signal) =>
                    openExistingPeer(
                      { id: binding.backend.id, connectExisting: launch.connectExisting },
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
              const guard = resumePolicy.get(peer)
              const checkPolicy = (cachedOnly?: true) => {
                if (!reviewedPolicy(cachedOnly)) return "policy-changed" as const
                const evidence = guard?.evidence()
                try {
                  if (evidence && launch.verify(evidence) === true) return
                } catch {
                  // A broken verifier is not positive evidence.
                }
                return "policy-unverified" as const
              }
              const refusal = checkPolicy()
              if (refusal) return yield* new FirstSendError({ reason: refusal })
              // Check before the durable mark and again at the SDK frame
              // writer. Once marked, even a blocked write stays uncertain.
              guard?.arm(() => checkPolicy(true) === undefined)
              const marked = yield* db.$client
                .withTransaction(
                  Effect.gen(function* () {
                    // Read the clock after acquiring SQLite's writer lock.
                    const time = yield* Clock.currentTimeMillis
                    if (time >= started + RESERVATION_MS) return false
                    const refusal = checkPolicy(true)
                    if (refusal) return refusal
                    return Boolean(yield* update(binding, reservation, attempted, time))
                  }),
                )
                .pipe(Effect.orDie, Effect.withTracerEnabled(false))
              if (marked !== true) return yield* new FirstSendError({ reason: marked || "slot-unavailable" })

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
                { ...attempted, kind: "acknowledged", stopReason: stopReason.value },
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
      return status(binding.state, yield* Clock.currentTimeMillis, sessionID)
    }),
  }
})
