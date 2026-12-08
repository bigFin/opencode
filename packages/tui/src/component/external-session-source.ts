import {
  isExternalRestoreRejectedError,
  isExternalRestoreUnavailableError,
  isForbiddenError,
  isInvalidRequestError,
  isLocationNotFoundError,
  isUnauthorizedError,
  type ExternalSessionScope,
  type OpenCodeClient,
} from "@opencode/client"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import path from "node:path"
import { createSignal } from "solid-js"
import { isRecord } from "../util/record"
import type { ExternalOpenFailure, ExternalSessionSource } from "./dialog-external-session-list"

export type ExternalSessionContext = {
  api: OpenCodeClient
  server: string
  directory: string
  projectID: string
  workspaceID?: string
}

type Catalog =
  | { type: "ready"; source: ExternalSessionSource }
  | { type: "empty" | "invalid-catalog" }
  | ExternalOpenFailure

const isSessionID = Schema.is(Session.ID)

// The DTO does not carry a server identity. Compare the originating SDK instance
// as well as the Location, before dispatch and after either outcome.
export async function loadExternalSessionCatalog(
  current: () => ExternalSessionContext | undefined,
  signal: AbortSignal,
): Promise<Catalog> {
  const context = current()
  if (!context || signal.aborted) return { type: "stale" }
  if (
    context.workspaceID !== undefined ||
    !nonblank(context.directory) ||
    !path.isAbsolute(context.directory) ||
    context.directory.includes("\0")
  )
    return { type: "unsupported-location" }
  if (!nonblank(context.server) || !nonblank(context.projectID)) return { type: "unavailable" }

  const sdk = context.api.experimental.externalSession
  const scope = { server: context.server, project: context.directory }
  const catalogSignal = signal
  const selected = (signal: AbortSignal) => {
    if (signal.aborted || catalogSignal.aborted) return false
    const next = current()
    return (
      next?.api === context.api &&
      next.server === context.server &&
      next.directory === context.directory &&
      next.projectID === context.projectID &&
      next.workspaceID === context.workspaceID
    )
  }
  const adaptersFor = async (signal: AbortSignal) => {
    const response = await sdk.catalog({ directory: context.directory }, { signal })
    if (!selected(signal) || !matchingScope(response?.location, context)) return
    return catalogAdapters(response.data?.adapters)
  }

  try {
    const adapters = await adaptersFor(signal)
    if (!selected(signal)) return { type: "stale" }
    if (!adapters) return { type: "invalid-catalog" }
    if (!adapters.length) return { type: "empty" }

    // Refresh can change restore eligibility without disabling browsing.
    const [latestCatalog, setLatestCatalog] = createSignal(adapters)
    const harnesses = adapters.map((adapter) => ({
      ...adapter,
      get canOpen() {
        return latestCatalog().some((item) => item.id === adapter.id && item.canOpen)
      },
    }))
    const list: ExternalSessionSource["list"] = adapters.some((adapter) => adapter.canList)
      ? async (target, signal) => {
          const unavailable = () => new Error("External session listing is unavailable for this scope.")
          const { cursor, harnessID } = target
          if (
            !selected(signal) ||
            target.server !== scope.server ||
            target.project !== scope.project ||
            !adapters.some((adapter) => adapter.id === harnessID && adapter.canList) ||
            (cursor !== undefined && !boundedID(cursor, 4096))
          )
            throw unavailable()
          try {
            // Explicit refresh rechecks the capability and reestablishes the
            // Location if it fell out of the server cache. Do not retry a page.
            if (target.refresh) {
              const refreshed = await adaptersFor(signal).catch(() => undefined)
              if (!selected(signal)) throw unavailable()
              setLatestCatalog(refreshed ?? [])
              if (!refreshed?.some((adapter) => adapter.id === harnessID && adapter.canList)) throw unavailable()
            }
            if (!selected(signal)) throw unavailable()
            const response = await sdk.list(
              { directory: context.directory, adapterID: harnessID, ...(cursor === undefined ? {} : { cursor }) },
              { signal },
            )
            if (!selected(signal) || !matchingScope(response?.location, context)) throw unavailable()
            const page = listPage(response.data, harnessID)
            if (!page) throw unavailable()
            return page
          } catch {
            // Do not expose SDK/adapter errors, which may include row metadata or cursors.
            throw unavailable()
          }
        }
      : undefined
    return {
      type: "ready",
      source: {
        scope,
        harnesses,
        list,
        async open(target, requestSignal) {
          if (!selected(requestSignal) || target.server !== scope.server || target.project !== scope.project)
            return { type: "stale" }
          const harness = harnesses.find((adapter) => adapter.id === target.harnessID)
          if (!harness) return { type: "adapter-unavailable" }
          if (!harness.canOpen) return { type: "unsupported" }
          if (!nonblank(target.externalID) || target.externalID.length > 4096) return { type: "invalid-request" }
          try {
            const response = await sdk.open(
              { directory: context.directory, adapterID: target.harnessID, externalSessionID: target.externalID },
              { signal: requestSignal },
            )
            if (!selected(requestSignal)) return { type: "stale" }
            const binding = response?.data
            if (
              !matchingScope(response?.location, context) ||
              binding?.adapterID !== target.harnessID ||
              binding.externalSessionID !== target.externalID ||
              !isSessionID(binding.sessionID) ||
              binding.readOnly !== true ||
              binding.history !== "unavailable"
            )
              return { type: "invalid-binding" }
            return {
              type: "opened",
              binding: {
                ...target,
                projectID: context.projectID,
                sessionID: binding.sessionID,
                history: binding.history,
              },
            }
          } catch (cause) {
            return selected(requestSignal) ? failure(cause) : { type: "stale" }
          }
        },
      },
    }
  } catch (cause) {
    return selected(signal) ? failure(cause) : { type: "stale" }
  }
}

function catalogAdapters(value: unknown): ExternalSessionSource["harnesses"] | undefined {
  if (!Array.isArray(value)) return
  const adapters = []
  const ids = new Set<string>()
  for (const adapter of value) {
    if (
      !isRecord(adapter) ||
      !boundedID(adapter.id, 256) ||
      ids.has(adapter.id) ||
      !nonblank(adapter.name) ||
      typeof adapter.exactID !== "boolean" ||
      (adapter.listing !== undefined && typeof adapter.listing !== "boolean")
    )
      return
    ids.add(adapter.id)
    adapters.push({ id: adapter.id, label: adapter.name, canList: adapter.listing === true, canOpen: adapter.exactID })
  }
  return adapters
}

function listPage(value: unknown, adapterID: string) {
  if (
    !isRecord(value) ||
    value.adapterID !== adapterID ||
    !Array.isArray(value.sessions) ||
    value.sessions.length > 50 ||
    (value.nextCursor !== undefined && !boundedID(value.nextCursor, 4096))
  )
    return
  const sessions: { id: string; title?: string }[] = []
  const ids = new Set<string>()
  for (const row of value.sessions) {
    if (
      !isRecord(row) ||
      !boundedID(row.externalSessionID, 4096) ||
      ids.has(row.externalSessionID) ||
      (row.title !== undefined &&
        (typeof row.title !== "string" || !row.title.isWellFormed() || Buffer.byteLength(row.title) > 512))
    )
      return
    // cwd isn't part of the projection. If an older/nonconforming peer leaks
    // raw metadata, don't present a row with an unverifiable location.
    if ("cwd" in row || "directory" in row || "workspaceID" in row || "projectID" in row) return
    ids.add(row.externalSessionID)
    sessions.push({ id: row.externalSessionID, title: row.title })
  }
  return { sessions, next: value.nextCursor }
}

function boundedID(value: unknown, max: number): value is string {
  return nonblank(value) && value.isWellFormed() && Buffer.byteLength(value) <= max
}

function matchingScope(value: ExternalSessionScope | undefined, context: ExternalSessionContext) {
  return value?.directory === context.directory && value.projectID === context.projectID && value.workspaceID === null
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function failure(cause: unknown): ExternalOpenFailure {
  if (isExternalRestoreUnavailableError(cause)) {
    if (cause.reason === "disabled") return { type: "unavailable" }
    if (cause.reason === "adapter-unavailable") return { type: "adapter-unavailable" }
    if (cause.reason === "unsupported-location") return { type: "unsupported-location" }
  }
  if (isExternalRestoreRejectedError(cause)) {
    if (cause.reason === "missing") return { type: "not-found" }
    if (cause.reason === "busy" || cause.reason === "unsupported" || cause.reason === "refused")
      return { type: cause.reason }
  }
  if (isLocationNotFoundError(cause)) return { type: "location-not-found" }
  if (isInvalidRequestError(cause)) return { type: "invalid-request" }
  if (isUnauthorizedError(cause)) return { type: "unauthorized" }
  if (isForbiddenError(cause)) return { type: "forbidden" }
  // ExternalRestoreUnknownError, transport failure, and unknown errors are
  // unverified outcomes, not a refusal or permission to retry automatically.
  return { type: "unknown" }
}
