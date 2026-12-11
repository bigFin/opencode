import { and, eq, isNull, sql } from "drizzle-orm"
import { Clock, Data, Effect, Exit, Option, Schema } from "effect"
import { HarnessPolicy, type HarnessPolicyIdentity, REJECT_EFFECT_APPROVAL_MODE } from "@opencode/schema/harness-policy"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { KVTable } from "../../kv/sql.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import type { SessionSchema } from "../schema.js"
import { SessionTable } from "../sql.js"
import { AcpBackend } from "./backend.js"
import { codexOperatorApprovals } from "./codex.js"
import { openExistingPeer, promptExistingOnce, SETUP_MS } from "./peer.js"
import { resumePolicy, type PolicyEvidence } from "./policy-evidence.js"
import { exactTargetKey, firstSendReceiptKey } from "./receipt.js"
import { replyCapture } from "./reply-capture.js"
import { RestoreRejection } from "./restore-rejection.js"
import { approvalDigest, cancelled, matchesApprovalToken, sendApproval, type Decision } from "./send-approval.js"

const REVIEW_MS = 120_000
const RESERVATION_MS = SETUP_MS + 15_000
const MAX_REVIEWS = 128
const MAX_DRAFT_BYTES = 32 * 1024
const PROMPT_MS = 120_000

const StopReason = Schema.Literals(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])
const decodeStopReason = Schema.decodeUnknownOption(StopReason)
const Turn = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const AttemptID = Schema.String.check(Schema.isUUID())
const turnOwner = { owner: Schema.String, wrapperID: Schema.String, turn: Turn }
const Prior = Schema.Struct({
  wrapperID: Schema.String,
  turn: Turn,
  attemptID: Schema.optional(AttemptID),
  stopReason: StopReason,
})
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
  Schema.Struct({
    kind: Schema.Literal("turn-reserved"),
    ...turnOwner,
    attemptID: AttemptID,
    until: Schema.Finite,
    prior: Schema.optional(Prior),
  }),
  Schema.Struct({ kind: Schema.Literal("turn-released"), ...turnOwner, prior: Schema.optional(Prior) }),
  Schema.Struct({ kind: Schema.Literal("turn-attempted"), ...turnOwner, attemptID: AttemptID }),
  Schema.Struct({
    kind: Schema.Literal("turn-acknowledged"),
    ...turnOwner,
    attemptID: AttemptID,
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
type SendDraft = Draft & { readonly approvalMode?: typeof REJECT_EFFECT_APPROVAL_MODE }

type Review = Draft & {
  readonly reviewID: string
  readonly expiresAt: number
  readonly directory: string
  readonly policy: typeof HarnessPolicy.Type
}

type Confirmation = Draft & { readonly reviewID: string; readonly policy: typeof HarnessPolicyIdentity.Type }
type TurnConfirmation = Confirmation & {
  readonly attemptID: string
  readonly turn: number
  readonly approvalToken?: string
}
type TurnReview = Review & { readonly attemptID: string; readonly turn: number }
type ApprovalAccess = Destination & { readonly attemptID: string; readonly approvalToken?: string }
type StopReason = typeof StopReason.Type
type Prior = typeof Prior.Type

type PriorFields = { priorTurn?: number; priorStopReason?: StopReason; priorAttemptID?: string }
type SendStatus =
  | { status: "not-started" }
  | ({ status: "not-attempted"; turn: number } & PriorFields)
  | ({ status: "reserved"; turn: number; attemptID: string } & PriorFields)
  | { status: "unknown"; turn: number; attemptID?: string }
  | { status: "acknowledged"; turn: number; attemptID?: string; stopReason: StopReason; multiTurn: boolean }
  | { status: "prior-attempt"; turn: number; outcome: "acknowledged" | "unknown" }

type SendConfirmation =
  | { status: "unknown"; turn: number; attemptID: string }
  | {
      status: "acknowledged"
      turn: number
      attemptID: string
      stopReason: StopReason
      multiTurn: boolean
      replyText?: string
      replyTruncated?: true
    }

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
  if (state?.kind === "reserved") return { status: state.until > now ? "reserved" : "not-attempted" }
  const receipt = turnStatus(state, now, wrapperID, false)
  switch (receipt.status) {
    case "acknowledged":
      return { status: "acknowledged", stopReason: receipt.stopReason }
    case "prior-attempt":
      return { status: "prior-attempt", outcome: receipt.outcome }
    case "not-attempted":
    case "reserved":
      // A pending/released later turn must not reopen the v1 first-send slot.
      if (receipt.priorStopReason) return { status: "acknowledged", stopReason: receipt.priorStopReason }
      return { status: receipt.status }
    default:
      return { status: receipt.status }
  }
}

function legacyReservationID(owner: string) {
  // A v1 reservation has no attempt ID. Give v2 readers a stable,
  // non-authorizing correlation ID without exposing the bearer review ID.
  const hex = createHash("sha256").update("acp-legacy-reservation:").update(owner).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function turnStatus(
  state: State | undefined,
  now: number,
  wrapperID: SessionSchema.ID,
  multiTurn: boolean,
): SendStatus {
  switch (state?.kind) {
    case undefined:
      return { status: "not-started" }
    case "reserved":
      return state.until > now
        ? { status: "reserved", turn: 1, attemptID: legacyReservationID(state.owner) }
        : { status: "not-attempted", turn: 1 }
    case "released":
      return { status: "not-attempted", turn: 1 }
    case "attempted":
    case "turn-attempted":
      // Includes an in-flight call and an interrupted process. Neither is safe to retry.
      return state.wrapperID === wrapperID
        ? {
            status: "unknown",
            turn: "turn" in state ? state.turn : 1,
            ...("attemptID" in state && { attemptID: state.attemptID }),
          }
        : { status: "prior-attempt", outcome: "unknown", turn: "turn" in state ? state.turn : 1 }
    case "acknowledged":
    case "turn-acknowledged":
      return state.wrapperID === wrapperID
        ? {
            status: "acknowledged",
            stopReason: state.stopReason,
            multiTurn,
            turn: "turn" in state ? state.turn : 1,
            ...("attemptID" in state && { attemptID: state.attemptID }),
          }
        : { status: "prior-attempt", outcome: "acknowledged", turn: "turn" in state ? state.turn : 1 }
    case "turn-reserved":
    case "turn-released": {
      const prior = state.prior
      if (state.wrapperID !== wrapperID || (prior && prior.wrapperID !== wrapperID))
        return prior
          ? { status: "prior-attempt", outcome: "acknowledged", turn: prior.turn }
          : { status: "prior-attempt", outcome: "unknown", turn: state.turn }
      const history = prior && {
        priorTurn: prior.turn,
        priorStopReason: prior.stopReason,
        ...(prior.attemptID && { priorAttemptID: prior.attemptID }),
      }
      return state.kind === "turn-reserved" && state.until > now
        ? { status: "reserved", turn: state.turn, attemptID: state.attemptID, ...history }
        : { status: "not-attempted", turn: state.turn, ...history }
    }
  }
}

const retryable = (receipt: Receipt) => receipt.status === "not-started" || receipt.status === "not-attempted"

function nextTurn(state: State | undefined, now: number, wrapperID: SessionSchema.ID, multiTurn: boolean) {
  const receipt = turnStatus(state, now, wrapperID, multiTurn)
  if (receipt.status === "not-started") return 1
  if (receipt.status === "not-attempted" && (receipt.turn === 1 || multiTurn)) return receipt.turn
  if (receipt.status === "acknowledged" && multiTurn && receipt.turn < Number.MAX_SAFE_INTEGER) return receipt.turn + 1
}

function priorAcknowledgement(state: State | undefined): Prior | undefined {
  if (state?.kind === "turn-reserved" || state?.kind === "turn-released") return state.prior
  if (state?.kind === "acknowledged" || state?.kind === "turn-acknowledged")
    return {
      wrapperID: state.wrapperID,
      turn: "turn" in state ? state.turn : 1,
      stopReason: state.stopReason,
      ...("attemptID" in state && { attemptID: state.attemptID }),
    }
}

const multiTurnEnabled = Effect.flatMap(Flag.Service, (flags) => flags.enabled("external_session_multi_turn"))
const approvalsEnabled = Flag.enabled("external_session_approvals")

const decodePolicy = Schema.decodeUnknownOption(HarnessPolicy)
const sameIdentity = (left: typeof HarnessPolicyIdentity.Type, right: typeof HarnessPolicyIdentity.Type) =>
  left.id === right.id && left.revision === right.revision

function qualification(backend: AcpBackend.ExistingDescriptor, directory: string, flag: boolean, cachedOnly?: true) {
  try {
    const interactiveApprovals = flag && codexOperatorApprovals() === true
    const current = backend.firstSendPolicy?.(directory, { cachedOnly, interactiveApprovals })
    if (!current || typeof current.verify !== "function" || typeof current.connectExisting !== "function") return
    if (
      current.approvalMode !== undefined &&
      (!interactiveApprovals || current.approvalMode !== REJECT_EFFECT_APPROVAL_MODE)
    )
      return
    const policy = decodePolicy(current.policy, { onExcessProperty: "error" })
    if (Option.isNone(policy)) return
    return { ...current, policy: Object.freeze(policy.value) }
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
// target fence and latest outcome survive a restart. The caller supplies the
// current Location services for every operation, including status reads.
export const makeFirstSend = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const reviews = new Map<
    string,
    {
      review: Readonly<TurnReview>
      turnAPI: boolean
      projectID: Effect.Success<typeof local>["projectID"]
      target: string
      previous: string | null
      approvalDigest?: Buffer
    }
  >()
  const approvals = new Map<
    string,
    {
      destination: Destination & { readonly directory: string }
      projectID: Effect.Success<typeof local>["projectID"]
      digest: Buffer
      broker: ReturnType<typeof sendApproval>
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
    if (state?.kind === "turn-reserved" || state?.kind === "turn-released") {
      if (state.turn !== (state.prior?.turn ?? 0) + 1) return yield* new FirstSendError({ reason: "unavailable" })
    }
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

  const authorizedApproval = Effect.fnUntraced(function* (input: ApprovalAccess) {
    const entry = approvals.get(input.attemptID)
    if (
      !entry ||
      input.sessionID !== entry.destination.sessionID ||
      input.adapterID !== entry.destination.adapterID ||
      input.externalSessionID !== entry.destination.externalSessionID ||
      !matchesApprovalToken(input.approvalToken, entry.digest)
    )
      return
    const binding = yield* selected(input).pipe(Effect.option)
    if (
      Option.isSome(binding) &&
      binding.value.scope.directory === entry.destination.directory &&
      binding.value.scope.projectID === entry.projectID &&
      approvals.get(input.attemptID) === entry
    )
      return entry.broker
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
        ${to.kind === "attempted" || to.kind === "turn-attempted" ? sql`AND ${input.bound} AND ${input.legacyClear}` : sql.empty()}
      RETURNING key
    `,
      )
      .pipe(Effect.orDie, Effect.withTracerEnabled(false))

  const selectedReceipt = Effect.fnUntraced(function* (destination: Destination) {
    const binding = yield* selected(destination)
    return status(binding.state, yield* Clock.currentTimeMillis, destination.sessionID)
  })

  const reviewDraft = Effect.fnUntraced(function* (input: SendDraft, turnAPI: boolean) {
    if (
      input.text.length > MAX_DRAFT_BYTES ||
      !input.text.trim() ||
      !input.text.isWellFormed() ||
      Buffer.byteLength(input.text) > MAX_DRAFT_BYTES
    )
      return yield* new FirstSendError({ reason: "invalid-draft" })
    const binding = yield* selected(input)
    const current = qualification(binding.backend, binding.scope.directory, yield* approvalsEnabled)
    if (!current) return yield* new FirstSendError({ reason: "unavailable" })
    if (
      "interactiveApprovals" in input ||
      (current.approvalMode ? !turnAPI || input.approvalMode !== current.approvalMode : "approvalMode" in input)
    )
      return yield* new FirstSendError({ reason: "invalid-review" })
    const now = yield* Clock.currentTimeMillis
    const turn = turnAPI
      ? nextTurn(binding.state, now, input.sessionID, yield* multiTurnEnabled)
      : retryable(status(binding.state, now, input.sessionID))
        ? 1
        : undefined
    if (turn === undefined) return yield* new FirstSendError({ reason: "slot-unavailable" })
    for (const [id, saved] of reviews) if (saved.review.expiresAt <= now) reviews.delete(id)
    if (reviews.size >= MAX_REVIEWS) return yield* new FirstSendError({ reason: "review-limit" })
    const review = Object.freeze({
      reviewID: randomUUID(),
      attemptID: randomUUID(),
      turn,
      expiresAt: now + REVIEW_MS,
      sessionID: input.sessionID,
      directory: binding.scope.directory,
      adapterID: input.adapterID,
      externalSessionID: input.externalSessionID,
      text: input.text,
      policy: current.policy,
    })
    const token = current.approvalMode ? randomBytes(32).toString("hex") : undefined
    reviews.set(review.reviewID, {
      review,
      turnAPI,
      projectID: binding.scope.projectID,
      target: binding.target,
      previous: binding.raw,
      ...(token !== undefined && { approvalDigest: approvalDigest(token) }),
    })
    return Object.freeze({ ...review, ...(token !== undefined && { approvalToken: token }) })
  })

  const confirmDraft = Effect.fnUntraced(function* (
    input: Confirmation,
    attempt?: Pick<TurnConfirmation, "attemptID" | "turn" | "approvalToken">,
  ) {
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
    const turnAPI = attempt !== undefined
    const scope = yield* local
    if (
      turnAPI !== saved.turnAPI ||
      (attempt && (attempt.attemptID !== draft.attemptID || attempt.turn !== draft.turn)) ||
      (saved.approvalDigest
        ? !matchesApprovalToken(attempt?.approvalToken, saved.approvalDigest)
        : attempt?.approvalToken !== undefined) ||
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
    const flags = yield* Flag.Service
    const approvalFlag = flags.enabled("external_session_approvals")
    const checkTurnFlag = Effect.gen(function* () {
      if (draft.turn > 1 && !(yield* multiTurnEnabled)) return yield* new FirstSendError({ reason: "unavailable" })
    })
    yield* checkTurnFlag
    const reviewedPolicy = (enabled: boolean, cachedOnly?: true) => {
      const current = qualification(binding.backend, draft.directory, enabled, cachedOnly)
      if (
        current &&
        (current.approvalMode === REJECT_EFFECT_APPROVAL_MODE) === (saved.approvalDigest !== undefined) &&
        sameIdentity(current.policy, draft.policy) &&
        current.policy.disclosure === draft.policy.disclosure
      )
        return current
    }
    if (!reviewedPolicy(yield* approvalFlag)) return yield* new FirstSendError({ reason: "policy-changed" })
    const started = yield* Clock.currentTimeMillis
    if (
      started >= draft.expiresAt ||
      binding.target !== saved.target ||
      binding.raw !== saved.previous ||
      (turnAPI
        ? nextTurn(binding.state, started, draft.sessionID, draft.turn > 1) !== draft.turn
        : !retryable(status(binding.state, started, draft.sessionID)))
    )
      return yield* new FirstSendError({ reason: "slot-unavailable" })

    // Reservation ownership is durable; the bearer review ID is not.
    const owner = randomUUID()
    const wrapperID = draft.sessionID
    const { turn, attemptID } = draft
    // A current v1 client may take a released Turn 1 slot, but must not
    // downgrade an already wrapper-bound fence to the legacy state format.
    const modernState = turnAPI || binding.state?.kind.startsWith("turn-")
    const prior = priorAcknowledgement(binding.state)
    const until = started + RESERVATION_MS
    const reservation = JSON.stringify(
      modernState
        ? ({ kind: "turn-reserved", owner, wrapperID, attemptID, turn, until, prior } satisfies State)
        : ({ kind: "reserved", owner, until } satisfies State),
    )
    const released = modernState
      ? ({ kind: "turn-released", owner, wrapperID, turn, prior } as const)
      : ({ kind: "released", owner } as const)
    const attempted = modernState
      ? ({ kind: "turn-attempted", owner, wrapperID, attemptID, turn } as const)
      : ({ kind: "attempted", owner, wrapperID } as const)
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
            Effect.flatMap(Clock.currentTimeMillis, (time) => update(binding, reservation, released, time)).pipe(
              Effect.asVoid,
            ),
        )
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const launch = reviewedPolicy(yield* approvalFlag)
            if (!launch) return yield* new FirstSendError({ reason: "policy-changed" })
            const capture = turnAPI ? replyCapture(draft.externalSessionID) : undefined
            let deadline = 0
            let evidence: () => PolicyEvidence | undefined = () => undefined
            const checkPolicy = (cachedOnly?: true) => {
              // Production Flag.enabled reads the latest loaded config synchronously.
              // Never use an older snapshot at the frame writer or when choosing an option.
              const enabled = Effect.runSyncExit(approvalFlag)
              if (!Exit.isSuccess(enabled) || !reviewedPolicy(enabled.value, cachedOnly))
                return "policy-changed" as const
              try {
                const live = evidence()
                if (live && launch.verify(live) === true) return
              } catch {
                // A broken verifier is not positive evidence.
              }
              return "policy-unverified" as const
            }
            const digest = saved.approvalDigest
            const broker =
              digest &&
              sendApproval({
                sessionID: draft.externalSessionID,
                attemptID,
                deadline: () => deadline,
                policyCurrent: () => checkPolicy(true) === undefined,
                onClose: () => approvals.delete(attemptID),
              })
            const peer = yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: (signal) =>
                  openExistingPeer(
                    { id: binding.backend.id, connectExisting: launch.connectExisting },
                    { backendID: draft.adapterID, cwd: draft.directory, sessionId: draft.externalSessionID },
                    {
                      requestPermission: broker?.requestPermission ?? (async () => cancelled()),
                      sessionUpdate: capture?.update ?? (() => {}),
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
            if (broker) {
              void peer.closed.then(broker.close, broker.close)
              yield* Effect.addFinalizer(() => Effect.sync(broker.close))
            }
            if ((yield* approved(draft.adapterID)) !== binding.backend)
              return yield* new FirstSendError({ reason: "unavailable" })
            yield* checkTurnFlag
            const guard = resumePolicy.get(peer)
            if (guard) evidence = guard.evidence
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
            const settle = () => {
              capture?.settle()
              broker?.close()
            }
            const response = yield* Effect.tryPromise(async () => {
              deadline = Date.now() + PROMPT_MS
              try {
                return await promptExistingOnce(peer, [{ type: "text", text: draft.text }], () => {
                  capture?.written()
                  if (broker && digest && broker.written())
                    approvals.set(attemptID, {
                      destination: {
                        directory: draft.directory,
                        sessionID: draft.sessionID,
                        adapterID: draft.adapterID,
                        externalSessionID: draft.externalSessionID,
                      },
                      projectID: saved.projectID,
                      digest,
                      broker,
                    })
                })
              } finally {
                settle()
              }
            }).pipe(
              Effect.timeoutOption(PROMPT_MS),
              Effect.catch(() => Effect.succeed(Option.none())),
              Effect.ensuring(Effect.sync(settle)),
            )
            const result = Option.getOrUndefined(response)
            const stopReason = decodeStopReason(result?.stopReason)
            const unknown = { status: "unknown", turn, attemptID } satisfies SendConfirmation
            if (stopReason._tag === "None" || broker?.uncertain() || (broker && checkPolicy(true))) return unknown
            const completed = yield* update(
              binding,
              JSON.stringify(attempted),
              attempted.kind === "turn-attempted"
                ? { ...attempted, kind: "turn-acknowledged", stopReason: stopReason.value }
                : { ...attempted, kind: "acknowledged", stopReason: stopReason.value },
              yield* Clock.currentTimeMillis,
            )
            if (!completed) return unknown
            return {
              status: "acknowledged",
              stopReason: stopReason.value,
              turn,
              attemptID,
              multiTurn: turnAPI && (yield* multiTurnEnabled),
              ...capture?.result(),
            } satisfies SendConfirmation
          }),
        )
      }),
    )
  })

  return {
    capability: Effect.fnUntraced(function* (destination: Destination) {
      const binding = yield* selected(destination)
      const now = yield* Clock.currentTimeMillis
      const current = qualification(binding.backend, binding.scope.directory, yield* approvalsEnabled)
      return current && !current.approvalMode && retryable(status(binding.state, now, destination.sessionID))
        ? { canSend: true as const, policy: current.policy }
        : { canSend: false as const }
    }),
    selectedReceipt,
    review: (input: Draft) =>
      reviewDraft(input, false).pipe(
        Effect.map(
          ({ attemptID: _attemptID, turn: _turn, approvalToken: _approvalToken, ...review }): Review =>
            Object.freeze(review),
        ),
      ),
    confirm: (input: Confirmation) =>
      confirmDraft(input).pipe(
        Effect.map((result) =>
          result.status === "acknowledged"
            ? { status: result.status, stopReason: result.stopReason }
            : { status: result.status },
        ),
      ),

    sendCapability: Effect.fnUntraced(function* (destination: Destination) {
      const binding = yield* selected(destination)
      const multiTurn = yield* multiTurnEnabled
      const turn = nextTurn(binding.state, yield* Clock.currentTimeMillis, destination.sessionID, multiTurn)
      const current = qualification(binding.backend, binding.scope.directory, yield* approvalsEnabled)
      return current && turn !== undefined
        ? {
            canSend: true as const,
            nextTurn: turn,
            multiTurn,
            policy: current.policy,
            ...(current.approvalMode && { approvalMode: current.approvalMode }),
          }
        : { canSend: false as const }
    }),
    sendReview: (input: SendDraft) => reviewDraft(input, true),
    sendConfirm: (input: TurnConfirmation) => confirmDraft(input, input),
    sendApprovalPending: Effect.fnUntraced(function* (input: ApprovalAccess) {
      const broker = yield* authorizedApproval(input)
      return { pending: broker?.pending() ?? null }
    }),
    sendApprovalReply: Effect.fnUntraced(function* (input: ApprovalAccess & { requestID: string; decision: Decision }) {
      const broker = yield* authorizedApproval(input)
      return { applied: broker?.reply(input.requestID, input.decision) ?? false }
    }),
    sendStatus: Effect.fnUntraced(function* (destination: Destination) {
      const binding = yield* selected(destination)
      return turnStatus(binding.state, yield* Clock.currentTimeMillis, destination.sessionID, yield* multiTurnEnabled)
    }),

    receipt: Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const binding = yield* load(sessionID)
      return status(binding.state, yield* Clock.currentTimeMillis, sessionID)
    }),
  }
})
