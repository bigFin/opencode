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
  const selected = (signal: AbortSignal) => {
    if (signal.aborted) return false
    const next = current()
    return (
      next?.api === context.api &&
      next.server === context.server &&
      next.directory === context.directory &&
      next.projectID === context.projectID &&
      next.workspaceID === context.workspaceID
    )
  }

  try {
    const response = await sdk.catalog({ directory: context.directory }, { signal })
    if (!selected(signal)) return { type: "stale" }
    if (!matchingScope(response?.location, context)) return { type: "invalid-catalog" }
    const adapters = response.data?.adapters
    if (
      !Array.isArray(adapters) ||
      !adapters.every(
        (adapter) =>
          nonblank(adapter?.id) &&
          adapter.id.length <= 256 &&
          nonblank(adapter.name) &&
          adapter.exactID === true &&
          adapter.listing === false,
      ) ||
      new Set(adapters.map((adapter) => adapter.id)).size !== adapters.length
    )
      return { type: "invalid-catalog" }
    if (!adapters.length) return { type: "empty" }

    return {
      type: "ready",
      source: {
        scope,
        harnesses: adapters.map((adapter) => ({ id: adapter.id, label: adapter.name, canList: false })),
        async open(target, requestSignal) {
          if (!selected(requestSignal) || target.server !== scope.server || target.project !== scope.project)
            return { type: "stale" }
          if (!adapters.some((adapter) => adapter.id === target.harnessID)) return { type: "adapter-unavailable" }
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
