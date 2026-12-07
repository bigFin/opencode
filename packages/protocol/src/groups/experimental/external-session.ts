import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Workspace } from "@opencode/schema/workspace"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ForbiddenError, InvalidRequestError, LocationNotFoundError } from "../../errors.js"

const Query = Schema.Struct({
  directory: Schema.String.annotate({ description: "Required absolute path of the current local project directory." }),
  workspaceID: Schema.optional(Workspace.ID).annotate({
    description: "Reserved for explicit workspace placement. Workspace restore is unavailable on this surface.",
  }),
})

const Scope = Schema.Struct({
  directory: AbsolutePath,
  workspaceID: Schema.Null,
  projectID: Project.ID,
}).annotate({ identifier: "ExternalSession.Scope" })

const Adapter = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  exactID: Schema.Literal(true),
  listing: Schema.Literal(false),
}).annotate({ identifier: "ExternalSession.Adapter" })

const Binding = Schema.Struct({
  sessionID: Session.ID,
  adapterID: Schema.String,
  externalSessionID: Schema.String,
  readOnly: Schema.Literal(true),
  history: Schema.Literal("unavailable"),
}).annotate({ identifier: "ExternalSession.Binding" })

const Open = Schema.Struct({
  adapterID: Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(256)),
  externalSessionID: Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(4096)),
}).annotate({ identifier: "ExternalSession.Open" })

export class ExternalRestoreUnavailableError extends Schema.TaggedError<ExternalRestoreUnavailableError>()(
  "ExternalRestoreUnavailableError",
  {
    reason: Schema.Literals(["disabled", "adapter-unavailable", "unsupported-location"]),
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class ExternalRestoreRejectedError extends Schema.TaggedError<ExternalRestoreRejectedError>()(
  "ExternalRestoreRejectedError",
  {
    reason: Schema.Literals(["missing", "busy", "unsupported", "refused"]),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class ExternalRestoreUnknownError extends Schema.TaggedError<ExternalRestoreUnknownError>()(
  "ExternalRestoreUnknownError",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

const annotations = (method: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.externalSession.${method}`,
    summary,
    description: `Experimental: may change without compatibility guarantees. ${description}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

const errors = [ForbiddenError, InvalidRequestError, LocationNotFoundError, ExternalRestoreUnavailableError] as const

export const ExternalSessionEndpoints = [
  HttpApiEndpoint.get("externalSession.catalog", "/api/experimental/external-session", {
    query: Query,
    success: Schema.Struct({ location: Scope, data: Schema.Struct({ adapters: Schema.Array(Adapter) }) }),
    error: errors,
  })
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
    .annotateMerge(
      annotations(
        "catalog",
        "Get external session restore adapters",
        "Lists qualified adapters without opening an agent.",
      ),
    ),
  HttpApiEndpoint.post("externalSession.open", "/api/experimental/external-session/open", {
    query: Query,
    payload: Open,
    success: Schema.Struct({ location: Scope, data: Binding }),
    error: [...errors, ExternalRestoreRejectedError, ExternalRestoreUnknownError],
  })
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
    .annotateMerge(
      annotations(
        "open",
        "Open a read-only external session",
        "Opens the exact ID with a configured adapter. Does not prompt, create an external replacement, or import history.",
      ),
    ),
] as const
