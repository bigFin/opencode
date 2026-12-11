import {
  isExternalFirstSendRejectedError,
  OpenCode,
  type ExperimentalExternalSessionFirstSendCapabilityInput,
} from "@opencode/client"
import { validApprovalText } from "@opencode/schema/external-approval"
import { REJECT_EFFECT_APPROVAL_MODE } from "@opencode/schema/harness-policy"
import { Schema } from "effect"
import path from "node:path"
import type { ApprovalEndpoints } from "../context/session-access"
import { isRecord } from "../util/record"
import type { ExternalFirstSendCapability, FirstSendDestination, LiveApproval, SendOffer } from "./external-first-send"
import { readFirstSendPolicy, sameFirstSendPolicy } from "./external-first-send-policy"

type Review = Parameters<ExternalFirstSendCapability["confirm"]>[0]
type Receipt = Awaited<ReturnType<ExternalFirstSendCapability["receipt"]>>
type ApprovalView = NonNullable<Parameters<ExternalFirstSendCapability["confirm"]>[1]>
type Operations = Pick<ExternalFirstSendCapability, "receipt" | "review" | "confirm" | "refresh" | "discardReview">
const stopReasons = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const
const unavailable = () => new Error("External first-send is unavailable for this binding.")
const validReviewID = Schema.is(Schema.String.check(Schema.isUUID()))
const validTurn = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)))
const validApprovalToken = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && /^[a-f0-9]{64}$/.test(value)

function decodeApproval(value: unknown, attemptID: string): Omit<LiveApproval, "reply"> | undefined {
  if (
    !isRecord(value) ||
    value.kind !== "command" ||
    (value.rejectEffect !== "decline" && value.rejectEffect !== "cancel") ||
    value.attemptID !== attemptID ||
    !validReviewID(value.requestID) ||
    !validApprovalText(value.command, 4096, true) ||
    !validApprovalText(value.cwd, 4096, true) ||
    !path.isAbsolute(value.cwd) ||
    (value.reason !== undefined && !validApprovalText(value.reason, 512)) ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= Date.now()
  )
    return
  return {
    requestID: value.requestID,
    attemptID,
    rejectEffect: value.rejectEffect,
    command: value.command,
    cwd: value.cwd,
    ...(typeof value.reason === "string" && { reason: value.reason }),
    expiresAt: value.expiresAt,
  }
}

function samePendingApproval(left: Omit<LiveApproval, "reply">, right: Omit<LiveApproval, "reply">) {
  return (
    left.command === right.command &&
    left.cwd === right.cwd &&
    left.reason === right.reason &&
    left.rejectEffect === right.rejectEffect &&
    left.expiresAt === right.expiresAt
  )
}

function receipt(value: unknown, confirmation = false): Receipt {
  if (isRecord(value)) {
    switch (value.status) {
      case "acknowledged": {
        const stopReason = stopReasons.find((reason) => reason === value.stopReason)
        if (stopReason) return { status: "acknowledged", stopReason }
        break
      }
      case "unknown":
        return { status: "unknown" }
      case "prior-attempt":
        if (!confirmation && (value.outcome === "unknown" || value.outcome === "acknowledged"))
          return { status: "prior-attempt", outcome: value.outcome }
        break
      case "not-started":
      case "reserved":
      case "not-attempted":
        if (!confirmation) return { status: value.status }
        break
    }
  }
  throw unavailable()
}

function turnReceipt(value: unknown, confirmation = false): Receipt {
  if (!isRecord(value)) throw unavailable()
  const result = receipt(value, confirmation)
  if (result.status === "not-started") return result
  if (
    !validTurn(value.turn) ||
    (value.attemptID !== undefined && !validReviewID(value.attemptID)) ||
    ((confirmation || result.status === "reserved") && !validReviewID(value.attemptID))
  )
    throw unavailable()
  const turn = value.turn
  const attempt = validReviewID(value.attemptID) ? { attemptID: value.attemptID } : {}
  if (result.status === "acknowledged") {
    if (typeof value.multiTurn !== "boolean") throw unavailable()
    const text = value.replyText
    // Render server-controlled text only as plain terminal-safe text. Status
    // is never a source of reply content, even if a server sends extra fields.
    const reply =
      confirmation &&
      typeof text === "string" &&
      text.isWellFormed() &&
      Buffer.byteLength(text) <= 32 * 1024 &&
      !/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\t]/g, ""))
        ? { replyText: text }
        : {}
    return {
      ...result,
      turn,
      ...attempt,
      multiTurn: value.multiTurn,
      ...reply,
      ...(confirmation && value.replyTruncated === true && { replyTruncated: true }),
    }
  }
  if (result.status === "reserved" || result.status === "not-attempted") {
    if (value.priorTurn === undefined && value.priorStopReason === undefined && value.priorAttemptID === undefined)
      return { ...result, turn, ...attempt }
    const priorStopReason = stopReasons.find((reason) => reason === value.priorStopReason)
    if (
      !validTurn(value.priorTurn) ||
      value.priorTurn !== turn - 1 ||
      !priorStopReason ||
      (value.priorAttemptID !== undefined && !validReviewID(value.priorAttemptID))
    )
      throw unavailable()
    return {
      ...result,
      turn,
      ...attempt,
      priorTurn: value.priorTurn,
      priorStopReason,
      ...(validReviewID(value.priorAttemptID) && { priorAttemptID: value.priorAttemptID }),
    }
  }
  return { ...result, turn, ...attempt }
}

function sameDestination(left: FirstSendDestination, right: FirstSendDestination) {
  return (
    left.server === right.server &&
    left.projectID === right.projectID &&
    left.directory === right.directory &&
    left.sessionID === right.sessionID &&
    left.adapterID === right.adapterID &&
    left.externalSessionID === right.externalSessionID
  )
}

export async function loadExternalFirstSend(options: {
  destination: FirstSendDestination
  headers?: Readonly<Record<string, string>>
  current: () => boolean
  signal: AbortSignal
  fetch?: typeof fetch
  sendSupported?: boolean
  approvalEndpoints?: ApprovalEndpoints
  statusOnlyOnUnavailable?: boolean
  locked?: boolean
}): Promise<ExternalFirstSendCapability | undefined> {
  const destination = Object.freeze({ ...options.destination })
  const server = URL.parse(destination.server)
  if (
    !options.current() ||
    options.signal.aborted ||
    !server ||
    (server.protocol !== "http:" && server.protocol !== "https:") ||
    server.username ||
    server.password ||
    server.search ||
    server.hash ||
    !path.isAbsolute(destination.directory) ||
    !destination.projectID ||
    !destination.sessionID ||
    !destination.adapterID ||
    !destination.externalSessionID
  )
    return

  const guard = (target: FirstSendDestination, signal?: AbortSignal) => {
    if (!options.current() || options.signal.aborted || signal?.aborted || !sameDestination(target, destination))
      throw unavailable()
  }
  // Clone only the selected endpoint's SDK configuration. Never follow a
  // redirect with credentials, the draft or the bearer review token.
  const transport = options.fetch ?? globalThis.fetch
  const sdk = OpenCode.make({
    baseUrl: server.href,
    headers: { ...options.headers },
    fetch: (async (url, init) => {
      guard(destination, init?.signal ?? undefined)
      const response = await transport(url, { ...init, redirect: "error", cache: "no-store" })
      // Only a genuine HTTP 409 may supply a typed pre-dispatch reason.
      if (response.status === 200 || response.status === 409) return response
      await response.body?.cancel()
      throw unavailable()
    }) as typeof fetch,
  }).experimental.externalSession
  const input = {
    directory: destination.directory,
    sessionID: destination.sessionID,
    adapterID: destination.adapterID,
    externalSessionID: destination.externalSessionID,
  } satisfies ExperimentalExternalSessionFirstSendCapabilityInput
  const readSignal = (signal: AbortSignal) => AbortSignal.any([signal, options.signal, AbortSignal.timeout(5000)])
  const turnAPI = options.sendSupported === true
  let prepared: { review: Review; token?: string } | undefined
  let generation = 0
  options.signal.addEventListener(
    "abort",
    () => {
      prepared = undefined
    },
    { once: true },
  )
  const status: ExternalFirstSendCapability["receipt"] = async (target, signal) => {
    guard(target, signal)
    try {
      const response = await (turnAPI ? sdk.sendStatus : sdk.firstSendStatus)(input, { signal: readSignal(signal) })
      guard(target, signal)
      return turnAPI ? turnReceipt(response) : receipt(response)
    } catch {
      throw unavailable()
    }
  }
  // A remounted view with an unresolved attempt may read status but may
  // not prepare a new send, even if the server advertises a free slot.
  const initial: Awaited<ReturnType<typeof probe>> = options.locked ? { statusOnly: true } : await probe(options.signal)
  let offer = initial?.offer
  const operations: Operations = {
    receipt: status,
    discardReview(review) {
      if (prepared?.review.reviewID === review.reviewID) prepared = undefined
    },
    ...(turnAPI && {
      refresh: async (target: FirstSendDestination, signal: AbortSignal) => {
        guard(target, signal)
        prepared = undefined
        ++generation
        offer = (await probe(signal))?.offer
        return offer
      },
    }),
    async review(draft, signal) {
      guard(draft, signal)
      if (!offer) throw unavailable()
      const expected = offer
      prepared = undefined
      const request = ++generation
      const text = draft.text
      try {
        const requestOptions = { signal: readSignal(signal) }
        const result = turnAPI
          ? await sdk.sendReview(
              { ...input, text, ...(expected.approvalMode && { approvalMode: expected.approvalMode }) },
              requestOptions,
            )
          : await sdk.firstSendReview({ ...input, text }, requestOptions)
        guard(draft, signal)
        const reviewedPolicy = readFirstSendPolicy(result?.policy)
        const attempt =
          turnAPI &&
          result &&
          "attemptID" in result &&
          "turn" in result &&
          validReviewID(result.attemptID) &&
          result.attemptID !== result.reviewID &&
          validTurn(result.turn) &&
          result.turn === expected.nextTurn
            ? { attemptID: result.attemptID, turn: result.turn }
            : undefined
        const token = result && "approvalToken" in result ? result.approvalToken : undefined
        if (
          request !== generation ||
          !validReviewID(result?.reviewID) ||
          !Number.isSafeInteger(result.expiresAt) ||
          result.expiresAt <= Date.now() ||
          !reviewedPolicy ||
          (turnAPI && !attempt) ||
          (expected.approvalMode ? !validApprovalToken(token) : token !== undefined) ||
          !sameFirstSendPolicy(expected.policy, reviewedPolicy)
        )
          throw unavailable()
        const review = Object.freeze({
          ...destination,
          text,
          reviewID: result.reviewID,
          expiresAt: result.expiresAt,
          policy: reviewedPolicy,
          ...attempt,
        })
        prepared = { review, ...(validApprovalToken(token) && { token }) }
        return { status: "ready", review }
      } catch (cause) {
        if (request === generation && isExternalFirstSendRejectedError(cause) && cause.reason === "slot-unavailable")
          return status(draft, signal)
        // Do not expose SDK errors: a broken server could echo the input.
        throw unavailable()
      }
    },
    async confirm(review, view) {
      guard(review)
      const frozen = prepared?.review
      if (
        !frozen ||
        frozen.reviewID !== review.reviewID ||
        frozen.attemptID !== review.attemptID ||
        frozen.turn !== review.turn ||
        frozen.text !== review.text ||
        frozen.expiresAt !== review.expiresAt ||
        frozen.expiresAt <= Date.now() ||
        !sameFirstSendPolicy(frozen.policy, review.policy)
      )
        throw unavailable()
      let token = prepared?.token
      prepared = undefined
      let stopWatching: (() => void) | undefined
      try {
        // Not tied to view disposal: leaving the view is not a Stop action.
        // The core coordinator owns the dispatch deadline.
        const confirmation = {
          ...input,
          text: frozen.text,
          reviewID: frozen.reviewID,
          policy: { id: frozen.policy.id, revision: frozen.policy.revision },
        }
        if (turnAPI) {
          if (!frozen.attemptID || !frozen.turn) throw unavailable()
          if (token && (!view || view.signal.aborted)) throw unavailable()
          const request = sdk.sendConfirm({
            ...confirmation,
            turn: frozen.turn,
            attemptID: frozen.attemptID,
            ...(token && { approvalToken: token }),
          })
          if (token && view) stopWatching = watchApprovals(frozen.attemptID, token, view)
          token = undefined
          const result = await request
          guard(review)
          const parsed = turnReceipt(result, true)
          if (parsed.attemptID !== frozen.attemptID || parsed.turn !== frozen.turn) throw unavailable()
          return parsed
        }
        const result = await sdk.firstSendConfirm(confirmation)
        guard(review)
        return receipt(result, true)
      } catch (cause) {
        guard(review)
        if (isExternalFirstSendRejectedError(cause)) {
          switch (cause.reason) {
            case "busy":
            case "missing":
            case "unsupported":
            case "refused":
            case "setup-failed":
            case "policy-changed":
            case "policy-unverified":
              return { status: "not-attempted", reason: cause.reason }
            case "slot-unavailable":
            case "invalid-review":
              return { status: "not-attempted" }
          }
        }
        throw unavailable()
      } finally {
        stopWatching?.()
      }
    },
  }

  function watchApprovals(attemptID: string, token: string | undefined, view: ApprovalView) {
    const stop = new AbortController()
    const signal = AbortSignal.any([view.signal, options.signal, stop.signal])
    const current = () => !signal.aborted && options.current()
    if (!current()) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let shown: LiveApproval | undefined
    let last: Omit<LiveApproval, "reply"> | undefined
    const handled = new Set<string>()
    const hide = () => {
      if (!shown) return
      shown = undefined
      view.show(null)
    }
    const finish = () => {
      token = undefined
      last = undefined
      clearTimeout(timer)
      hide()
    }
    signal.addEventListener("abort", finish, { once: true })
    async function poll() {
      if (!current() || token === undefined) return stop.abort()
      try {
        const value = await sdk.sendApprovalPending(
          { ...input, attemptID, approvalToken: token },
          { signal: readSignal(signal) },
        )
        if (!current()) return stop.abort()
        const details = decodeApproval(value?.pending, attemptID)
        if (!details || handled.has(details.requestID)) return hide()
        if (last?.requestID === details.requestID) {
          if (!samePendingApproval(last, details)) {
            handled.add(details.requestID)
            return hide()
          }
          if (shown?.requestID === details.requestID) return
        } else if (last) {
          handled.add(last.requestID)
        }
        last = details
        let replying = false
        const approval = Object.freeze({
          ...details,
          async reply(decision: "allow-once" | "deny") {
            if (!current() || token === undefined || shown !== approval || replying || Date.now() >= details.expiresAt)
              return
            replying = true
            try {
              const result = await sdk.sendApprovalReply(
                { ...input, attemptID, approvalToken: token, requestID: details.requestID, decision },
                { signal: readSignal(signal) },
              )
              if (current() && typeof result?.applied === "boolean") {
                handled.add(details.requestID)
                if (shown === approval) hide()
              }
            } catch {
              // Never resend a decision automatically; wait for the next live read.
            } finally {
              replying = false
            }
          },
        })
        shown = approval
        view.show(approval)
      } catch {
        hide()
      } finally {
        if (current()) timer = setTimeout(() => void poll(), 250)
        else stop.abort()
      }
    }
    void poll()
    return () => stop.abort()
  }
  if (offer) return { ...offer, ...operations }
  if (!initial?.statusOnly && !options.statusOnlyOnUnavailable) return
  try {
    const existing = await status(destination, options.signal)
    if (
      ["unknown", "acknowledged", "prior-attempt", "reserved"].includes(existing.status) ||
      options.statusOnlyOnUnavailable
    )
      return { statusOnly: true, initialReceipt: existing, ...operations }
  } catch {
    if (options.statusOnlyOnUnavailable) return { statusOnly: true, ...operations }
  }

  async function probe(signal: AbortSignal): Promise<{ offer?: SendOffer; statusOnly?: true } | undefined> {
    try {
      const result = await (turnAPI ? sdk.sendCapability : sdk.firstSendCapability)(input, {
        signal: readSignal(signal),
      })
      guard(destination, signal)
      if (result?.canSend === false) return { statusOnly: true }
      if (result?.canSend !== true) return
      const policy = readFirstSendPolicy(result.policy)
      if (!policy) return
      const approvalMode = "approvalMode" in result ? result.approvalMode : undefined
      if (
        options.approvalEndpoints === "partial" ||
        "interactiveApprovals" in result ||
        ("approvalMode" in result &&
          (approvalMode !== REJECT_EFFECT_APPROVAL_MODE || !turnAPI || options.approvalEndpoints !== "complete"))
      )
        return { statusOnly: true }
      if (!turnAPI) return { offer: { policy } }
      if (
        "nextTurn" in result &&
        validTurn(result.nextTurn) &&
        "multiTurn" in result &&
        typeof result.multiTurn === "boolean" &&
        (result.nextTurn === 1 || result.multiTurn)
      )
        return {
          offer: {
            policy,
            nextTurn: result.nextTurn,
            multiTurn: result.multiTurn,
            ...(approvalMode === REJECT_EFFECT_APPROVAL_MODE ? { approvalMode } : {}),
          },
        }
    } catch {
      return
    }
  }
}
