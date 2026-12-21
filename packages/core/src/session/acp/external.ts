export * as SessionAcpExternal from "./external.js"

import path from "node:path"
import { Model as ModelSchema } from "@opencode/schema/model"
import { statSync } from "node:fs"
import { Provider } from "@opencode/schema/provider"
import { and, eq } from "drizzle-orm"
import { Cause, Effect, Option, Schema } from "effect"
import { canonicalPath, forkSession, listSessions, type ExternalSessionSummary } from "#acp-connection"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { KV } from "../../kv.js"
import { KVTable } from "../../kv/sql.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { Model } from "../../model.js"
import { Session } from "../../session.js"
import { SessionEvent } from "../event.js"
import { SessionProjector } from "../projector.js"
import { SessionSchema } from "../schema.js"
import { AcpBackend } from "./backend.js"
import {
  acquireTargetLease,
  claimTargetIfAbsent,
  exitUnconfirmed,
  fenceExit,
  leaseActive,
  leaseKey,
  ProcessStart,
  removeTargetIfOwned,
  type TargetLease,
  withTargetLease,
  withTargetLock,
  writerTarget,
} from "./lease.js"
import {
  accountContextToken,
  ExternalBinding,
  externalBindingKey,
  externalTargetKey,
  pendingKey,
  unsentSteerKey,
  withoutExternalMetadata,
} from "./mapping.js"
import { readHistory } from "./reader.js"
import { cachedHistory, replaceHistory, snapshotKey, snapshotScope } from "./snapshot.js"

const LIST_TIMEOUT_MS = 15_000
const FORK_TIMEOUT_MS = 30_000

export {
  acquireTargetLease,
  claimTargetIfAbsent,
  exitUnconfirmed,
  fenceExit,
  leaseActive,
  leaseKey,
  ProcessStart,
  removeTargetIfOwned,
  type TargetLease,
  withTargetLease,
  withTargetLock,
  writerTarget,
}

// A lazy open accepts arbitrary IDs. A successful _session/read returning {}
// alone does not attest to the thread's directory. Keep recent observations
// for list-before-open; an existing owner gets durable evidence immediately.
const listed = new WeakMap<KV.Interface, Set<string>>()

export interface BackendInfo {
  readonly id: string
  readonly name: string
  readonly providerID: Provider.ID
}

export class BackendNotFoundError extends Schema.TaggedError<BackendNotFoundError>()(
  "SessionAcpExternal.BackendNotFoundError",
  { backendID: Schema.String },
) {
  override get message() {
    return `ACP backend not found or unavailable: ${this.backendID}`
  }
}

export class BackendUnavailableError extends Schema.TaggedError<BackendUnavailableError>()(
  "SessionAcpExternal.BackendUnavailableError",
  { backendID: Schema.String, message: Schema.String },
) {}

export class InvalidSessionIdError extends Schema.TaggedError<InvalidSessionIdError>()(
  "SessionAcpExternal.InvalidSessionIdError",
  { message: Schema.String, kind: Schema.optional(Schema.Literal("acpNotBound")) },
) {}

export class AccountContextMismatchError extends Schema.TaggedError<AccountContextMismatchError>()(
  "SessionAcpExternal.AccountContextMismatchError",
  { backendID: Schema.String, message: Schema.String },
) {}

export class ListFailedError extends Schema.TaggedError<ListFailedError>()("SessionAcpExternal.ListFailedError", {
  backendID: Schema.String,
  message: Schema.String,
}) {}

export class ForkUnsupportedError extends Schema.TaggedError<ForkUnsupportedError>()(
  "SessionAcpExternal.ForkUnsupportedError",
  { message: Schema.String },
) {}

export class ForkConflictError extends Schema.TaggedError<ForkConflictError>()("SessionAcpExternal.ForkConflictError", {
  message: Schema.String,
}) {}

export class FeatureDisabledError extends Schema.TaggedError<FeatureDisabledError>()(
  "SessionAcpExternal.FeatureDisabledError",
  { message: Schema.String },
) {}

const requireEnabled = (flags: Option.Option<Flag.Interface>) =>
  Effect.gen(function* () {
    if (Option.isNone(flags)) return
    if (yield* flags.value.enabled("acp_external_sessions")) return
    return yield* new FeatureDisabledError({
      message: "External ACP session discovery is disabled; enable experimental.acp_external_sessions.",
    })
  })

function shortSessionId(sessionId: string) {
  return sessionId.length <= 12 ? sessionId : sessionId.slice(0, 8)
}

function findEligibleModel(backend: AcpBackend.Descriptor, availableModels: readonly Model.Info[], directory: string) {
  const eligible = availableModels.filter((item) => item.providerID === backend.providerID && !item.package)
  const found = eligible.find(
    (item) =>
      backend.resolve(eligible, ModelSchema.Ref.make({ providerID: item.providerID, id: item.id }), directory) !==
      undefined,
  )
  return found ? ModelSchema.Ref.make({ providerID: found.providerID, id: found.id }) : undefined
}

export const listBackends = Effect.fn("SessionAcpExternal.listBackends")(function* () {
  const backends = yield* AcpBackend.Service
  const flags = yield* Effect.serviceOption(Flag.Service)
  yield* requireEnabled(flags)
  const models = yield* Effect.serviceOption(Model.Service)
  const location = yield* Effect.serviceOption(Location.Service)
  const enabled = yield* backends.list(flags)
  const availableModels = Option.isSome(models) ? yield* models.value.available() : undefined
  const directory = Option.isSome(location) ? location.value.directory : ""
  const visible =
    availableModels === undefined
      ? enabled
      : enabled.filter((backend) => findEligibleModel(backend, availableModels, directory) !== undefined)
  return visible.map(
    (backend): BackendInfo => ({
      id: backend.id,
      name: backend.name,
      providerID: backend.providerID,
    }),
  )
})

export const listExternalSessions = Effect.fn("SessionAcpExternal.listExternalSessions")(function* (input: {
  readonly backendID: string
  readonly cursor?: string
}) {
  const backends = yield* AcpBackend.Service
  const flags = yield* Effect.serviceOption(Flag.Service)
  yield* requireEnabled(flags)
  const location = yield* Location.Service
  const backend = yield* backends.getById(input.backendID, flags)
  if (!backend) return yield* new BackendNotFoundError({ backendID: input.backendID })
  yield* resolveEligibleModel(backend, location.directory)
  const account = yield* backends.account(backend, "external")
  yield* requireAvailableAccount(backend, account)
  const list = backend.listSessions ?? listSessions
  const result = yield* Effect.tryPromise({
    try: (signal) =>
      list(backend.command, location.directory, AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]), {
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(account?.env ? { env: account.env } : {}),
      }),
    catch: (cause) =>
      new ListFailedError({
        backendID: backend.id,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  })
  const accountContext = accountContextToken(backend.id, account?.key)
  if (result?.supportsList !== true) return { supportsList: false, sessions: [], nextCursor: undefined, accountContext }

  const kv = yield* KV.Service
  const targets = listed.get(kv) ?? new Set<string>()
  listed.set(kv, targets)
  const cwd = canonicalPath(location.directory)
  const page = new Map<string, string>()
  const rows: readonly ExternalSessionSummary[] = Array.isArray(result.sessions) ? result.sessions : []
  const sessions = rows.filter(
    (item) =>
      item &&
      typeof item.sessionId === "string" &&
      !!item.sessionId.trim() &&
      typeof item.cwd === "string" &&
      path.isAbsolute(item.cwd) &&
      (item.title === undefined || typeof item.title === "string") &&
      (item.updatedAt === undefined || typeof item.updatedAt === "string") &&
      canonicalPath(item.cwd) === cwd,
  )
  for (const item of sessions) {
    const target = externalTargetKey(backend.id, cwd, item.sessionId, account?.key, location.workspaceID)
    page.set(target, item.sessionId)
    targets.delete(target)
    targets.add(target)
    if (targets.size > 4096) targets.delete(targets.values().next().value!)
  }
  if (page.size > 0) {
    const { db } = yield* Database.Service
    // Check the reverse claim and forward binding in the same transaction as
    // the write. A concurrent move, delete or unbind must not resurrect a row.
    const confirm = Effect.gen(function* () {
      for (const [target, sessionId] of page) {
        const owner = yield* kv.get(target)
        if (typeof owner !== "string") continue
        const key = externalBindingKey(owner)
        const decoded = Schema.decodeUnknownOption(ExternalBinding)(yield* kv.get(key))
        if (Option.isNone(decoded)) continue
        const binding = decoded.value
        if (
          !binding.listed &&
          binding.backendID === backend.id &&
          binding.providerID === backend.providerID &&
          binding.cwd === cwd &&
          binding.workspaceID === location.workspaceID &&
          binding.accountKey === account?.key &&
          binding.sessionId === sessionId
        ) {
          yield* kv.set(key, { ...binding, listed: true })
        }
      }
    })
    yield* db.transaction(() => confirm, { behavior: "immediate" }).pipe(Effect.orDie)
  }
  return {
    supportsList: true,
    sessions,
    nextCursor: typeof result.nextCursor === "string" ? result.nextCursor : undefined,
    accountContext,
  }
})

class ExternalTargetClaimConflict extends Error {
  constructor() {
    super("External ACP target already claimed")
  }
}

export const openExternalSession = Effect.fn("SessionAcpExternal.openExternalSession")(function* (input: {
  readonly backendID: string
  readonly sessionId: string
  readonly title?: string
  readonly accountContext?: string
}) {
  const sessionId = input.sessionId
  if (!sessionId.trim()) {
    return yield* new InvalidSessionIdError({ message: "External session ID cannot be empty" })
  }
  const backends = yield* AcpBackend.Service
  const flags = yield* Effect.serviceOption(Flag.Service)
  yield* requireEnabled(flags)
  const kv = yield* KV.Service
  const location = yield* Location.Service
  const sessions = yield* Session.Service
  const backend = yield* backends.getById(input.backendID, flags)
  if (!backend) return yield* new BackendNotFoundError({ backendID: input.backendID })
  const account = yield* backends.account(backend, "external")
  yield* requireAvailableAccount(backend, account)
  const currentAccountContext = accountContextToken(backend.id, account?.key)
  if (input.accountContext !== undefined && input.accountContext !== currentAccountContext) {
    return yield* new AccountContextMismatchError({
      backendID: backend.id,
      message: `Active ${backend.name} account changed since sessions were listed; refresh and try again`,
    })
  }
  const cwd = canonicalPath(location.directory)
  const workspaceID = location.workspaceID
  const targetKey = externalTargetKey(backend.id, cwd, sessionId, account?.key, workspaceID)

  const lookupExisting = Effect.fnUntraced(function* () {
    const existingRaw = yield* kv.get(targetKey)
    if (typeof existingRaw !== "string") return { stale: undefined as string | undefined, found: undefined }
    const existingID = SessionSchema.ID.make(existingRaw)
    const existing = yield* sessions.get(existingID).pipe(Effect.orElseSucceed(() => undefined))
    const binding = Schema.decodeUnknownOption(ExternalBinding)(yield* kv.get(externalBindingKey(existingID)))
    if (
      existing &&
      canonicalPath(existing.location.directory) === cwd &&
      (existing.location.workspaceID ?? undefined) === (workspaceID ?? undefined) &&
      Option.isSome(binding) &&
      binding.value.backendID === backend.id &&
      binding.value.providerID === backend.providerID &&
      canonicalPath(binding.value.cwd) === cwd &&
      (binding.value.workspaceID ?? undefined) === (workspaceID ?? undefined) &&
      binding.value.sessionId === sessionId &&
      (binding.value.accountKey ?? undefined) === account?.key
    ) {
      return {
        stale: undefined as string | undefined,
        found: {
          session: existing,
          created: false,
          backendID: backend.id,
          externalSessionId: sessionId,
        },
      }
    }
    return { stale: existingRaw, found: undefined }
  })

  return yield* withTargetLock(
    targetKey,
    Effect.gen(function* () {
      const model = yield* resolveEligibleModel(backend, location.directory)
      const initial = yield* lookupExisting()
      if (initial.found) return initial.found
      const database = yield* Effect.serviceOption(Database.Service)
      if (Option.isSome(database) && (yield* leaseActive(database.value.db, targetKey)))
        return yield* new BackendUnavailableError({ backendID: backend.id, message: "External ACP target is busy" })
      if (initial.stale !== undefined) {
        if (Option.isSome(database)) {
          yield* database.value.db
            .delete(KVTable)
            .where(and(eq(KVTable.key, targetKey), eq(KVTable.value, initial.stale)))
            .run()
            .pipe(Effect.orDie)
        } else if ((yield* kv.get(targetKey)) === initial.stale) {
          yield* kv.remove(targetKey)
        }
      }
      const created = yield* createWrapper({
        backend,
        cwd,
        workspaceID,
        sessionId,
        account,
        model,
        title: input.title,
        listed: listed.get(kv)?.has(targetKey),
      })
      if (created) return created
      const winner = yield* lookupExisting()
      if (winner.found) return winner.found
      return yield* new BackendUnavailableError({
        backendID: backend.id,
        message: `Concurrent external session open conflicted for ${sessionId}; retry`,
      })
    }),
  )
})

const requireAvailableAccount = Effect.fnUntraced(function* (
  backend: AcpBackend.Descriptor,
  account?: AcpBackend.Account,
) {
  if (account?.unavailable)
    return yield* new BackendUnavailableError({
      backendID: backend.id,
      message: `Active ${backend.name} account is unavailable`,
    })
  const profileHome =
    process.platform === "win32" ? (account?.env?.USERPROFILE ?? account?.env?.HOME) : account?.env?.HOME
  if (profileHome) {
    const directory = (() => {
      try {
        return statSync(profileHome).isDirectory()
      } catch {
        return false
      }
    })()
    if (!directory) {
      return yield* new BackendUnavailableError({
        backendID: backend.id,
        message: `Selected ${backend.name} profile directory is unavailable`,
      })
    }
  }
})

const resolveEligibleModel = Effect.fnUntraced(function* (backend: AcpBackend.Descriptor, directory: string) {
  const models = yield* Effect.serviceOption(Model.Service)
  if (Option.isNone(models)) return undefined
  const availableModels = yield* models.value.available()
  const found = findEligibleModel(backend, availableModels, directory)
  if (!found) {
    return yield* new BackendUnavailableError({
      backendID: backend.id,
      message: `ACP backend ${backend.name} has no available ACP-routable model`,
    })
  }
  return found
})

const createWrapper = Effect.fnUntraced(function* (input: {
  readonly backend: AcpBackend.Descriptor
  readonly cwd: string
  readonly workspaceID?: Location.Ref["workspaceID"]
  readonly sessionId: string
  readonly account?: AcpBackend.Account
  readonly model?: ModelSchema.Ref
  readonly title?: string
  readonly listed?: boolean
}) {
  const { backend, cwd, workspaceID, sessionId, account, model } = input
  const location = yield* Location.Service
  const kv = yield* KV.Service
  const sessions = yield* Session.Service
  const target = externalTargetKey(backend.id, cwd, sessionId, account?.key, workspaceID)
  const ref = LocationServiceMap.canonical(Location.Ref.make({ directory: location.directory, workspaceID }))
  const title = input.title?.trim()
  const scope = {
    backendID: backend.id,
    providerID: backend.providerID,
    sessionId,
    cwd,
    ...(workspaceID ? { workspaceID } : {}),
    ...(account?.key ? { accountKey: account.key } : {}),
  }
  const binding: ExternalBinding = {
    ...scope,
    ...(input.listed ? { listed: true } : {}),
    ...(title ? { title } : {}),
  }
  // Commit the wrapper and both binding directions together. The remote fork is
  // not part of this transaction; the caller retains its ID if attachment fails.
  return yield* sessions
    .create(
      {
        location: ref,
        title: title || `${backend.name} (${shortSessionId(sessionId)})`,
        ...(model ? { model } : {}),
        metadata: { acpExternal: { ...scope, backendName: backend.name } },
      },
      {
        commit: (createdID) =>
          Effect.gen(function* () {
            yield* kv.set(externalBindingKey(createdID), binding)
            if (!(yield* claimTargetIfAbsent(target, createdID).pipe(Effect.provideService(KV.Service, kv))))
              yield* Effect.die(new ExternalTargetClaimConflict())
          }),
      },
    )
    .pipe(
      Effect.map((session) => ({
        session,
        created: true as const,
        backendID: backend.id,
        externalSessionId: sessionId,
      })),
      Effect.catchDefect((defect) =>
        defect instanceof ExternalTargetClaimConflict ? Effect.succeed(undefined) : Effect.die(defect),
      ),
    )
})

const boundSession = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
  const flags = yield* Effect.serviceOption(Flag.Service)
  yield* requireEnabled(flags)
  const sessions = yield* Session.Service
  const kv = yield* KV.Service
  const session = yield* sessions.get(sessionID)
  const decoded = Schema.decodeUnknownOption(ExternalBinding)(yield* kv.get(externalBindingKey(sessionID)))
  if (Option.isNone(decoded) || !decoded.value.sessionId.trim() || !decoded.value.cwd)
    return yield* new InvalidSessionIdError({
      message: "Session is not bound to an external ACP session",
      kind: "acpNotBound",
    })
  const binding = decoded.value
  const target = externalTargetKey(
    binding.backendID,
    canonicalPath(binding.cwd),
    binding.sessionId,
    binding.accountKey,
    binding.workspaceID,
  )
  return { session, binding, target, flags, kv }
})

const requireExit = Effect.fnUntraced(function* (target: string, backendID: string) {
  if (yield* exitUnconfirmed(target))
    return yield* new BackendUnavailableError({
      backendID,
      message: "Previous external ACP process exit is unconfirmed",
    })
})

const boundAuthorization = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, accountContext?: string) {
  const { binding, target, kv, flags } = yield* boundSession(sessionID)
  const scope = snapshotScope(binding)
  const location = yield* Location.Service
  const backends = yield* AcpBackend.Service
  const mismatch = new InvalidSessionIdError({ message: "External ACP session scope or ownership changed" })

  const authorize = Effect.fnUntraced(function* () {
    const current = yield* boundSession(sessionID)
    if (
      snapshotScope(current.binding) !== scope ||
      canonicalPath(current.session.location.directory) !== binding.cwd ||
      canonicalPath(location.directory) !== binding.cwd ||
      current.session.location.workspaceID !== binding.workspaceID ||
      location.workspaceID !== binding.workspaceID ||
      (yield* kv.get(target)) !== sessionID
    )
      return yield* mismatch
    const backend = yield* backends.getById(binding.backendID, flags)
    if (!backend) return yield* new BackendNotFoundError({ backendID: binding.backendID })
    if (backend.providerID !== binding.providerID) return yield* mismatch
    const account = yield* backends.account(backend, "external")
    if (account?.unavailable || account?.key !== binding.accountKey)
      return yield* new AccountContextMismatchError({
        backendID: backend.id,
        message: account?.unavailable
          ? `Active ${backend.name} account is unavailable`
          : `Active ${backend.name} account changed since the session was attached`,
      })
    yield* requireAvailableAccount(backend, account)
    if (accountContext !== undefined && accountContext !== accountContextToken(backend.id, account?.key))
      return yield* new AccountContextMismatchError({
        backendID: backend.id,
        message: `Active ${backend.name} account does not match the requested account context`,
      })
    return { backend, account, listed: current.binding.listed }
  })
  return { binding, target, kv, scope, mismatch, authorize }
})

export const history = Effect.fn("SessionAcpExternal.history")(function* (sessionID: SessionSchema.ID, sync = false) {
  const { binding, target, kv, scope, mismatch, authorize } = yield* boundAuthorization(sessionID)
  const checked = authorize().pipe(
    Effect.tapError((error) =>
      error instanceof AccountContextMismatchError || error instanceof InvalidSessionIdError
        ? kv.remove(snapshotKey(sessionID))
        : Effect.void,
    ),
  )
  if (!sync) {
    yield* checked
    return yield* cachedHistory(kv, sessionID, scope)
  }
  const { db } = yield* Database.Service
  return yield* withTargetLease(
    db,
    target,
    (message) => new BackendUnavailableError({ backendID: binding.backendID, message }),
    Effect.fnUntraced(function* (onSpawn: (pid: number) => Promise<void>) {
      const { backend, account } = yield* checked
      const accountContext = accountContextToken(backend.id, account?.key)
      const context = yield* Effect.context<Session.Service | KV.Service>()
      const run = Effect.runPromiseWith(context)
      // Cancellation must join teardown before releasing the target semaphore.
      let task: ReturnType<typeof readHistory> | undefined
      const replay = yield* Effect.tryPromise({
        try: (signal) => {
          task = readHistory({
            onSpawn,
            backend,
            binding,
            account,
            accountContext,
            signal,
            verify: async () => {
              const current = await run(checked, { signal })
              if (!current.listed) throw new Error("ACP history scope unconfirmed; list sessions in this project first")
            },
          })
          void task.catch((cause) => fenceExit(target, cause))
          return task
        },
        catch: (cause) =>
          new BackendUnavailableError({
            backendID: backend.id,
            message:
              cause instanceof SyntaxError
                ? "Malformed ACP history frame"
                : cause instanceof Error
                  ? cause.message
                  : "ACP history read failed",
          }),
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await task?.catch(() => {})
            })
            yield* checked.pipe(Effect.ignore)
          }),
        ),
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            Effect.fail(new BackendUnavailableError({ backendID: backend.id, message: "ACP history read timed out" })),
        }),
        Effect.result,
      )
      yield* checked
      const snapshot = yield* Effect.fromResult(replay)
      const updated = yield* replaceHistory(kv, sessionID, scope, target, snapshot)
      if (!updated) return yield* mismatch
      return updated
    }),
  )
})

const recoveryUnresolved = Effect.fnUntraced(function* (kv: KV.Interface, sessionID: SessionSchema.ID) {
  // Fail closed even for malformed or legacy recovery records.
  return (
    (yield* kv.get(pendingKey(sessionID))) !== undefined || (yield* kv.get(unsentSteerKey(sessionID))) !== undefined
  )
})

export const forkExternalSession = Effect.fn("SessionAcpExternal.forkExternalSession")(function* (input: {
  readonly sessionID: SessionSchema.ID
  readonly accountContext?: string
}) {
  const { sessionID, accountContext } = input
  const { binding, target, kv, authorize } = yield* boundAuthorization(sessionID, accountContext)
  const { db } = yield* Database.Service
  const location = yield* Location.Service
  const unavailable = (message: string) => new BackendUnavailableError({ backendID: binding.backendID, message })
  const checkSource = Effect.fnUntraced(function* () {
    const current = yield* authorize()
    if (!current.listed)
      return yield* new InvalidSessionIdError({
        message: "ACP fork scope unconfirmed; list sessions in this project first",
      })
    if (yield* recoveryUnresolved(kv, sessionID))
      return yield* new ForkConflictError({ message: "Cannot fork while ACP input recovery is unresolved" })
    return current
  })
  // Authorize before exposing lease state, then recheck under the lease before launching.
  yield* checkSource()
  yield* requireExit(target, binding.backendID)
  if (yield* leaseActive(db, target)) return yield* unavailable("External ACP target is busy")
  return yield* withTargetLease(
    db,
    target,
    unavailable,
    Effect.fnUntraced(function* (onSpawn) {
      const { backend, account } = yield* checkSource()
      const model = yield* resolveEligibleModel(backend, binding.cwd)
      const run = Effect.runPromiseWith(yield* Effect.context<Session.Service | KV.Service>())
      // An interrupted HTTP request still owns the lease until the child is reaped or fenced.
      let task: ReturnType<typeof forkSession> | undefined
      const outcome = yield* Effect.promise((signal) => {
        task = forkSession(
          backend.command,
          binding.cwd,
          binding.sessionId,
          AbortSignal.any([signal, AbortSignal.timeout(FORK_TIMEOUT_MS)]),
          {
            env: account?.env,
            onSpawn,
            verify: async (signal) => {
              const result = await run(checkSource().pipe(Effect.result), { signal })
              if (result._tag === "Failure") throw result.failure
            },
          },
        ).then((result) => {
          if (result.status === "shutdown-failed") fenceExit(target, result.cause)
          return result
        })
        return task
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            await task
          }),
        ),
      )
      const attachmentMessage = (child: string, detail: string) =>
        `ACP harness created external session ${JSON.stringify(child)}, but local attachment failed: ${detail}. Attach this externalSessionId manually instead of forking again.`
      const verifyAttachment = (child: string) =>
        checkSource().pipe(
          Effect.mapError((error) => {
            const message = attachmentMessage(child, error.message)
            if (error instanceof AccountContextMismatchError)
              return new AccountContextMismatchError({ backendID: error.backendID, message })
            if (error instanceof ForkConflictError) return new ForkConflictError({ message })
            // A source that is no longer authorized is not a retryable transport failure.
            return new InvalidSessionIdError({
              message,
              kind: error instanceof InvalidSessionIdError ? error.kind : undefined,
            })
          }),
        )
      const detail = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
      if (outcome.status === "shutdown-failed") {
        if (outcome.outcome.status === "forked") {
          yield* verifyAttachment(outcome.outcome.sessionId)
          return yield* unavailable(attachmentMessage(outcome.outcome.sessionId, detail(outcome.cause)))
        }
        if (outcome.outcome.status === "unknown")
          return yield* unavailable(
            `ACP fork outcome unknown: ${detail(outcome.cause)}. Check the harness before retrying.`,
          )
        return yield* unavailable(`ACP fork failed before dispatch: ${detail(outcome.cause)}`)
      }
      if (outcome.status === "unsupported")
        return yield* new ForkUnsupportedError({ message: `${backend.name} does not support ACP session fork` })
      if (outcome.status === "not-dispatched") {
        if (
          outcome.cause instanceof AccountContextMismatchError ||
          outcome.cause instanceof InvalidSessionIdError ||
          outcome.cause instanceof ForkConflictError
        )
          return yield* outcome.cause
        return yield* unavailable(`ACP fork failed before dispatch: ${detail(outcome.cause)}`)
      }
      if (outcome.status === "unknown")
        return yield* unavailable(
          `ACP fork outcome unknown: ${detail(outcome.cause)}. Check the harness before retrying.`,
        )
      const child = outcome.sessionId
      yield* verifyAttachment(child)
      const childTarget = externalTargetKey(backend.id, binding.cwd, child, account?.key, binding.workspaceID)
      return yield* Effect.gen(function* () {
        if (
          (yield* kv.get(childTarget)) !== undefined ||
          (yield* exitUnconfirmed(childTarget)) ||
          (yield* leaseActive(db, childTarget))
        )
          return yield* unavailable("Returned external session is already claimed or busy in this project")
        // Do not lock a second target while holding the source lock: a harness
        // can return another source's ID. The reverse-claim INSERT arbitrates races.
        const created = yield* createWrapper({
          backend,
          account,
          model,
          cwd: binding.cwd,
          workspaceID: location.workspaceID,
          sessionId: child,
        })
        if (!created) return yield* unavailable("Returned external session is already claimed in this project")
        return created
      }).pipe(
        Effect.catchCause((cause) => Effect.fail(unavailable(attachmentMessage(child, detail(Cause.squash(cause)))))),
      )
    }),
  )
})

export const unbind = Effect.fn("SessionAcpExternal.unbind")(function* (sessionID: SessionSchema.ID) {
  const { target, binding } = yield* boundSession(sessionID)
  const bus = yield* Bus.Service
  const { db } = yield* Database.Service
  return yield* withTargetLock(
    target,
    Effect.gen(function* () {
      yield* requireExit(target, binding.backendID)
      // Reclaim stale rows outside the event transaction. A new lease racing
      // this check is rejected by the transactional presence check below.
      const busy = new BackendUnavailableError({ backendID: binding.backendID, message: "External ACP target is busy" })
      if (yield* leaseActive(db, target)) return yield* busy
      const expected = (yield* Bus.latestSequence(db, sessionID)) + 1
      const current = yield* boundSession(sessionID)
      const conflict = new InvalidSessionIdError({ message: "External ACP session changed during detachment; retry" })
      if (current.target !== target) return yield* conflict
      const metadata = { ...withoutExternalMetadata(current.session.metadata), acpDetached: true }
      yield* bus.publish(
        SessionEvent.MetadataUpdated,
        { sessionID, metadata },
        {
          commit: (sequence) =>
            Effect.gen(function* () {
              if (sequence !== expected) return yield* conflict
              const row = Schema.decodeUnknownOption(ExternalBinding)(
                yield* current.kv.get(externalBindingKey(sessionID)),
              )
              if (Option.isNone(row) || snapshotScope(row.value) !== snapshotScope(binding)) return yield* conflict
              if ((yield* current.kv.get(leaseKey(target))) !== undefined) return yield* busy
              // Both recovery keys are removed when settled. Fail closed even for
              // malformed or legacy records; an uncertain send cannot be replayed.
              if (yield* recoveryUnresolved(current.kv, sessionID))
                return yield* new InvalidSessionIdError({
                  message: "Cannot detach while ACP input recovery is unresolved",
                })
              yield* SessionProjector.releaseAcpState(db, sessionID)
            }),
        },
      )
      return { sessionID, detached: true as const }
    }),
  )
})

export type { ExternalSessionSummary }
