import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Environment } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { AcpBackend } from "@opencode/core/session/acp/backend"
import { FirstSendError, makeFirstSend } from "@opencode/core/session/acp/first-send"
import { openExisting } from "@opencode/core/session/acp/open-existing"
import { RestoreRejection } from "@opencode/core/session/acp/restore-rejection"
import { ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
import {
  ExternalFirstSendRejectedError,
  ExternalFirstSendUnavailableError,
  ExternalRestoreRejectedError,
  ExternalRestoreUnavailableError,
  ExternalRestoreUnknownError,
} from "@opencode/protocol/groups/experimental/external-session"
import type { Workspace } from "@opencode/schema/workspace"
import { Effect } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import path from "node:path"
import { CorsConfig } from "../../cors"
import { locationErrors } from "../../location"

type Query = { readonly directory: string; readonly workspaceID?: Workspace.ID }

const refusal = {
  missing: "The harness did not find that external session.",
  busy: "This session is still open in its original harness. Close it there, then try again.",
  unsupported: "The harness does not support opening this external session.",
  refused: "The harness refused to open the exact external session.",
} as const

const sendRefusal = {
  ...refusal,
  busy: "The original writer is still active. No prompt was sent. After release, review the draft again.",
  "invalid-draft": "Provide a nonblank text draft of at most 32 KiB.",
  "invalid-review": "The review is no longer valid or does not match this exact draft and destination.",
  "review-limit": "Too many unexpired reviews.",
  "slot-unavailable": "The reviewed attempt slot is no longer available. Check status before reviewing again.",
  "setup-failed": "The server could not open the exact session for sending. No prompt was sent.",
} as const

function sendError(error: FirstSendError) {
  if (error.reason === "unavailable" || error.reason === "legacy-receipt")
    return new ExternalFirstSendUnavailableError({ message: "External first-send is unavailable for this binding." })
  return new ExternalFirstSendRejectedError({ reason: error.reason, message: sendRefusal[error.reason] })
}

export const makeExternalSession = Effect.gen(function* () {
  const locations = yield* LocationServiceMap.Service
  const cors = yield* CorsConfig
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  const firstSend = yield* makeFirstSend

  const scoped = <A, E, R>(query: Query, request: HttpServerRequest.HttpServerRequest, use: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const origin = request.headers.origin
      if (origin !== undefined) {
        const parsed = URL.parse(origin)
        const sameHost =
          parsed &&
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.host === request.headers.host
        if (!sameHost && !cors?.cors?.includes(origin))
          return yield* new ForbiddenError({ message: "External restore request origin is not allowed." })
      }
      const params = new URL(request.url, "http://localhost").searchParams
      if (
        params.getAll("directory").length !== 1 ||
        params.getAll("workspaceID").length > 1 ||
        !path.isAbsolute(query.directory) ||
        query.directory.includes("\0")
      )
        return yield* new InvalidRequestError({
          field: "directory",
          message: "Specify one absolute project directory for external restore.",
        })
      // Do not boot/provision workspaces on a catalog or restore request. The
      // qualified ACP transport runs locally and cannot act in a remote workspace.
      if (query.workspaceID !== undefined)
        return yield* new ExternalRestoreUnavailableError({
          reason: "unsupported-location",
          message: "External restore is available only in local project directories.",
        })
      const ref = LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(query.directory) }))
      return yield* Effect.gen(function* () {
        const actual = yield* Location.Service
        if (actual.directory !== ref.directory || actual.workspaceID !== ref.workspaceID)
          return yield* new ExternalRestoreUnavailableError({
            reason: "unsupported-location",
            message: "The server did not resolve the requested restore location.",
          })
        return yield* use
      }).pipe(Effect.provide(locations.get(ref)), locationErrors, Effect.scoped)
    })

  const configured = Effect.gen(function* () {
    const placement = yield* Location.Service
    const environment = yield* Environment.Service
    if (!environment.local || placement.workspaceID !== undefined)
      return yield* new ExternalRestoreUnavailableError({
        reason: "unsupported-location",
        message: "External restore is available only in local project directories.",
      })
    const location = {
      directory: placement.directory,
      workspaceID: null,
      projectID: placement.project.id,
    } as const
    const flags = yield* Flag.Service
    const enabled = yield* flags.enabled("external_session_restore")
    if (!enabled) return { enabled, location, adapters: [] }
    const backends = yield* AcpBackend.Service
    const adapters = yield* backends.existing(flags)
    return { enabled, location, adapters }
  })

  const send = <A, E, R>(
    query: Query,
    request: HttpServerRequest.HttpServerRequest,
    operation: Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
      )
      return yield* scoped(query, request, operation)
    })

  // Authorization is server-wide, not a principal service. Do not bind to
  // claimed headers or credentials. The bearer review is scoped by Core to
  // this process, canonical binding, and the exact draft.
  return {
    firstSendCapability: (
      query: Query,
      payload: Parameters<typeof firstSend.capability>[0],
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      send(
        query,
        request,
        firstSend.capability(payload).pipe(
          Effect.orElseSucceed(() => false),
          Effect.map((canSend) => ({ canSend })),
        ),
      ),
    firstSendReview: (
      query: Query,
      payload: Parameters<typeof firstSend.review>[0],
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      send(
        query,
        request,
        firstSend.review(payload).pipe(
          Effect.map(({ reviewID, expiresAt }) => ({ reviewID, expiresAt })),
          Effect.mapError(sendError),
        ),
      ),
    firstSendConfirm: (
      query: Query,
      payload: Parameters<typeof firstSend.confirm>[0],
      request: HttpServerRequest.HttpServerRequest,
    ) => send(query, request, firstSend.confirm(payload).pipe(Effect.mapError(sendError))),
    firstSendStatus: (
      query: Query,
      payload: Parameters<typeof firstSend.selectedReceipt>[0],
      request: HttpServerRequest.HttpServerRequest,
    ) => send(query, request, firstSend.selectedReceipt(payload).pipe(Effect.mapError(sendError))),
    catalog: (query: Query, request: HttpServerRequest.HttpServerRequest) =>
      scoped(
        query,
        request,
        configured.pipe(
          Effect.map((result) => ({
            location: result.location,
            data: {
              adapters: result.adapters.map((backend) => ({
                id: backend.id,
                name: backend.name,
                exactID: true as const,
                listing: false as const,
              })),
            },
          })),
        ),
      ),
    open: (
      query: Query,
      payload: { readonly adapterID: string; readonly externalSessionID: string },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      scoped(
        query,
        request,
        Effect.gen(function* () {
          const { enabled, adapters, location } = yield* configured
          if (!enabled)
            return yield* new ExternalRestoreUnavailableError({
              reason: "disabled",
              message: "External session restore is disabled for this project.",
            })
          const backend = adapters.find((adapter) => adapter.id === payload.adapterID)
          if (!backend)
            return yield* new ExternalRestoreUnavailableError({
              reason: "adapter-unavailable",
              message: "This project does not offer exact-ID restore for that adapter.",
            })
          const binding = yield* openExisting({ backend, sessionId: payload.externalSessionID }).pipe(
            Effect.provideService(Bus.Service, bus),
            Effect.provideService(Database.Service, database),
            Effect.mapError((cause) =>
              cause instanceof RestoreRejection
                ? new ExternalRestoreRejectedError({ reason: cause.reason, message: refusal[cause.reason] })
                : new ExternalRestoreUnknownError({
                    message: "The server could not confirm the restore. No prompt was sent.",
                  }),
            ),
          )
          return {
            location: { ...location, directory: binding.target.directory },
            data: {
              sessionID: binding.sessionID,
              adapterID: binding.target.backendID,
              externalSessionID: binding.target.sessionId,
              readOnly: true as const,
              history: "unavailable" as const,
            },
          }
        }),
      ),
  }
})
