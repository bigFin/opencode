import {
  isExternalFirstSendRejectedError,
  OpenCode,
  type ExperimentalExternalSessionFirstSendCapabilityInput,
} from "@opencode/client"
import { Schema } from "effect"
import path from "node:path"
import { isRecord } from "../util/record"
import type { ExternalFirstSendCapability, FirstSendDestination } from "./external-first-send"
import { readFirstSendPolicy, sameFirstSendPolicy } from "./external-first-send-policy"

type Review = Parameters<ExternalFirstSendCapability["confirm"]>[0]
type Receipt = Awaited<ReturnType<ExternalFirstSendCapability["receipt"]>>
const stopReasons = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const
const unavailable = () => new Error("External first-send is unavailable for this binding.")
const validReviewID = Schema.is(Schema.String.check(Schema.isUUID()))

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
  let prepared: Review | undefined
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
      const response = await sdk.firstSendStatus(input, { signal: readSignal(signal) })
      guard(target, signal)
      return receipt(response)
    } catch {
      throw unavailable()
    }
  }
  const policy = await probe()
  if (!policy || "statusOnly" in policy) return policy
  return {
    policy,
    receipt: status,
    async review(draft, signal) {
      guard(draft, signal)
      prepared = undefined
      const request = ++generation
      const text = draft.text
      try {
        const result = await sdk.firstSendReview({ ...input, text }, { signal: readSignal(signal) })
        guard(draft, signal)
        const reviewedPolicy = readFirstSendPolicy(result?.policy)
        if (
          request !== generation ||
          !validReviewID(result?.reviewID) ||
          !Number.isSafeInteger(result.expiresAt) ||
          result.expiresAt <= Date.now() ||
          !reviewedPolicy ||
          !sameFirstSendPolicy(policy, reviewedPolicy)
        )
          throw unavailable()
        prepared = Object.freeze({
          ...destination,
          text,
          reviewID: result.reviewID,
          expiresAt: result.expiresAt,
          policy: reviewedPolicy,
        })
        return { status: "ready", review: prepared }
      } catch (cause) {
        if (request === generation && isExternalFirstSendRejectedError(cause) && cause.reason === "slot-unavailable")
          return status(draft, signal)
        // Do not expose SDK errors: a broken server could echo the input.
        throw unavailable()
      }
    },
    async confirm(review) {
      guard(review)
      const frozen = prepared
      if (
        !frozen ||
        frozen.reviewID !== review.reviewID ||
        frozen.text !== review.text ||
        frozen.expiresAt !== review.expiresAt ||
        frozen.expiresAt <= Date.now() ||
        !sameFirstSendPolicy(frozen.policy, review.policy)
      )
        throw unavailable()
      prepared = undefined
      try {
        // Not tied to view disposal: leaving the view is not a Stop action.
        // The core coordinator owns the dispatch deadline.
        const result = await sdk.firstSendConfirm({
          ...input,
          text: frozen.text,
          reviewID: frozen.reviewID,
          policy: { id: frozen.policy.id, revision: frozen.policy.revision },
        })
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
      }
    },
  }

  async function probe() {
    try {
      const result = await sdk.firstSendCapability(input, { signal: readSignal(options.signal) })
      guard(destination)
      if (result?.canSend === true) return readFirstSendPolicy(result.policy)
      if (result?.canSend !== false) return
      // False may mean a fenced attempt. Only an authorized receipt can
      // distinguish it from an unapproved backend. Never offer Send here.
      const existing = await status(destination, options.signal)
      if (!["unknown", "acknowledged", "prior-attempt", "reserved"].includes(existing.status)) return
      return {
        statusOnly: true as const,
        initialReceipt: existing,
        receipt: status,
        review: async () => {
          throw unavailable()
        },
        confirm: async () => {
          throw unavailable()
        },
      }
    } catch {
      return
    }
  }
}
