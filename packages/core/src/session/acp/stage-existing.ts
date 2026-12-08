import { Clock, Effect } from "effect"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { type ExistingVerifier, verifyExistingBinding } from "./peer.js"
import { readReceipt, receiptCandidate, rememberReceipt } from "./receipt.js"

// Private staging only. Do not project SessionEvent.Created or return a Session ID.
// A caller must resolve the configured descriptor before using this operation.
export const stageExisting = Effect.fn("SessionAcp.stageExisting")(function* (input: {
  readonly backend: ExistingVerifier
  readonly sessionId: string
  readonly modelID?: string
}) {
  const location = yield* Location.Service
  const environment = yield* Environment.Service
  if (!environment.local || (input.backend.verifyRead && location.workspaceID !== undefined))
    return yield* Effect.fail(new Error("ACP verification requires a local execution environment"))
  const binding = LocationServiceMap.canonical(
    Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  )
  const target = {
    directory: binding.directory,
    workspaceID: binding.workspaceID,
    backendID: input.backend.id,
    sessionId: input.sessionId,
  }
  const db = (yield* Database.Service).db
  const now = yield* Clock.currentTimeMillis
  const candidate = yield* Effect.try(() => receiptCandidate(target, now))
  // Always verify, even for a known target. A receipt is not authority to open or send later.
  yield* Effect.tryPromise((signal) =>
    verifyExistingBinding(input.backend, { ...target, cwd: binding.directory }, input.modelID, signal),
  )
  const rows = yield* db.$client
    .unsafe<{ value: string }>(rememberReceipt, [...candidate])
    .withoutTransform.pipe(Effect.withTracerEnabled(false))
  return { receiptID: yield* Effect.try(() => readReceipt(rows[0])), target }
})
