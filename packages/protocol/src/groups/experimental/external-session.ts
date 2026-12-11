import { Project } from "@opencode/schema/project"
import { HarnessPolicy, HarnessPolicyIdentity, REJECT_EFFECT_APPROVAL_MODE } from "@opencode/schema/harness-policy"
import { AbsolutePath, PositiveInt } from "@opencode/schema/schema"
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
  exactID: Schema.Boolean.annotate({
    description: "Whether the adapter can verify and create a new exact-ID wrapper.",
  }),
  listing: Schema.Boolean,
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

export const ExternalListCursor = Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(4096))
export const ExternalListMaxRows = 50
export const ExternalListTitle = Schema.String.check(Schema.isMaxLength(512))
export const ExternalListInput = Schema.Struct({
  adapterID: Open.fields.adapterID,
  cursor: Schema.optional(ExternalListCursor),
}).annotate({ identifier: "ExternalSession.ListInput" })

const ListPage = Schema.Struct({
  adapterID: Open.fields.adapterID,
  sessions: Schema.Array(
    Schema.Struct({
      externalSessionID: Open.fields.externalSessionID,
      title: Schema.optional(ExternalListTitle),
    }),
  ).check(Schema.isMaxLength(ExternalListMaxRows)),
  nextCursor: Schema.optional(ExternalListCursor),
}).annotate({ identifier: "ExternalSession.ListPage" })

export class ExternalListUnavailableError extends Schema.TaggedError<ExternalListUnavailableError>()(
  "ExternalListUnavailableError",
  { reason: Schema.Literals(["disabled", "adapter-unavailable", "location-not-ready"]), message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class ExternalListUnsupportedError extends Schema.TaggedError<ExternalListUnsupportedError>()(
  "ExternalListUnsupportedError",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class ExternalListFailedError extends Schema.TaggedError<ExternalListFailedError>()(
  "ExternalListFailedError",
  { reason: Schema.Literals(["peer-failed", "invalid-page"]), message: Schema.String },
  { httpApiStatus: 502 },
) {}

const destination = { ...Open.fields, sessionID: Session.ID }
const text = Schema.String.check(Schema.isMaxLength(32 * 1024))
const reviewID = Schema.String.check(Schema.isUUID())
const Destination = Schema.Struct(destination).annotate({ identifier: "ExternalSession.FirstSendDestination" })
const Draft = Schema.Struct({ ...destination, text }).annotate({ identifier: "ExternalSession.FirstSendDraft" })
const Confirm = Schema.Struct({ ...destination, text, reviewID, policy: HarnessPolicyIdentity }).annotate({
  identifier: "ExternalSession.FirstSendConfirm",
})
const Review = Schema.Struct({ reviewID, expiresAt: Schema.Int, policy: HarnessPolicy }).annotate({
  identifier: "ExternalSession.FirstSendReview",
})
const Capability = Schema.Union([
  Schema.Struct({ canSend: Schema.Literal(false) }),
  Schema.Struct({ canSend: Schema.Literal(true), policy: HarnessPolicy }),
]).annotate({ identifier: "ExternalSession.FirstSendCapability" })
const stopReason = Schema.Literals(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])
const Confirmation = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unknown") }),
  Schema.Struct({
    status: Schema.Literal("acknowledged"),
    stopReason,
  }),
]).annotate({ identifier: "ExternalSession.FirstSendConfirmation" })
const Status = Schema.Union([
  Confirmation,
  Schema.Struct({ status: Schema.Literals(["not-started", "reserved", "not-attempted"]) }),
  Schema.Struct({
    status: Schema.Literal("prior-attempt"),
    outcome: Schema.Literals(["unknown", "acknowledged"]),
  }),
]).annotate({ identifier: "ExternalSession.FirstSendStatus" })

const attemptID = Schema.String.check(Schema.isUUID())
const turn = PositiveInt
const approvalMode = Schema.optionalKey(Schema.Literal(REJECT_EFFECT_APPROVAL_MODE))
const approvalToken = Schema.optionalKey(Schema.String)
const SendDraft = Schema.Struct({ ...Draft.fields, approvalMode }).annotate({
  identifier: "ExternalSession.SendDraft",
})
const SendCapability = Schema.Union([
  Schema.Struct({ canSend: Schema.Literal(false) }),
  Schema.Struct({
    canSend: Schema.Literal(true),
    nextTurn: turn,
    multiTurn: Schema.Boolean,
    policy: HarnessPolicy,
    approvalMode,
  }),
]).annotate({ identifier: "ExternalSession.SendCapability" })
const SendReview = Schema.Struct({
  reviewID,
  attemptID,
  turn,
  expiresAt: Schema.Int,
  policy: HarnessPolicy,
  approvalToken,
}).annotate({
  identifier: "ExternalSession.SendReview",
})
const SendConfirm = Schema.Struct({ ...Confirm.fields, turn, attemptID, approvalToken }).annotate({
  identifier: "ExternalSession.SendConfirm",
})
// Missing credentials are indistinguishable from a wrong credential on the broker routes.
const ApprovalAccess = Schema.Struct({ ...destination, attemptID, approvalToken }).annotate({
  identifier: "ExternalSession.SendApprovalAccess",
})
const requestID = Schema.String.check(Schema.isUUID())
const ApprovalReply = Schema.Struct({
  ...ApprovalAccess.fields,
  requestID,
  decision: Schema.Literals(["allow-once", "deny"]),
}).annotate({ identifier: "ExternalSession.SendApprovalReply" })
const PendingApproval = Schema.Struct({
  requestID,
  attemptID,
  kind: Schema.Literal("command"),
  rejectEffect: Schema.Literals(["decline", "cancel"]),
  command: Schema.String,
  cwd: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  expiresAt: Schema.Int,
}).annotate({ identifier: "ExternalSession.PendingApproval" })
const acknowledged = { status: Schema.Literal("acknowledged"), stopReason, turn, multiTurn: Schema.Boolean }
const unknown = { status: Schema.Literal("unknown"), turn }
const SendConfirmation = Schema.Union([
  Schema.Struct({ ...unknown, attemptID }),
  Schema.Struct({
    ...acknowledged,
    attemptID,
    replyText: Schema.optionalKey(text),
    replyTruncated: Schema.optionalKey(Schema.Literal(true)),
  }),
]).annotate({ identifier: "ExternalSession.SendConfirmation" })
const prior = {
  priorTurn: Schema.optionalKey(turn),
  priorStopReason: Schema.optionalKey(stopReason),
  priorAttemptID: Schema.optionalKey(attemptID),
}
const SendStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("not-started") }),
  Schema.Struct({ status: Schema.Literal("not-attempted"), turn, ...prior }),
  Schema.Struct({ status: Schema.Literal("reserved"), turn, attemptID, ...prior }),
  Schema.Struct({ ...unknown, attemptID: Schema.optionalKey(attemptID) }),
  Schema.Struct({ ...acknowledged, attemptID: Schema.optionalKey(attemptID) }),
  Schema.Struct({
    status: Schema.Literal("prior-attempt"),
    outcome: Schema.Literals(["unknown", "acknowledged"]),
    turn,
  }),
]).annotate({ identifier: "ExternalSession.SendStatus" })

export class ExternalFirstSendUnavailableError extends Schema.TaggedError<ExternalFirstSendUnavailableError>()(
  "ExternalFirstSendUnavailableError",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class ExternalFirstSendRejectedError extends Schema.TaggedError<ExternalFirstSendRejectedError>()(
  "ExternalFirstSendRejectedError",
  {
    reason: Schema.Literals([
      "invalid-draft",
      "invalid-review",
      "review-limit",
      "slot-unavailable",
      "setup-failed",
      "policy-changed",
      "policy-unverified",
      "missing",
      "busy",
      "unsupported",
      "refused",
    ]),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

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
const sendErrors = [...errors, ExternalFirstSendUnavailableError, ExternalFirstSendRejectedError] as const

const sendEndpoint = <const Name extends string, P extends Schema.Top, S extends Schema.Top>(
  method: Name,
  segment: string,
  payload: P,
  success: S,
  summary: string,
  description: string,
) =>
  HttpApiEndpoint.post(`externalSession.${method}`, `/api/experimental/external-session/${segment}`, {
    query: Query,
    payload,
    success,
    error: sendErrors,
  })
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
    .annotateMerge(annotations(method, summary, description))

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
  HttpApiEndpoint.post("externalSession.list", "/api/experimental/external-session/list", {
    query: Query,
    payload: ExternalListInput,
    success: Schema.Struct({ location: Scope, data: ListPage }),
    error: [...errors, ExternalListUnavailableError, ExternalListUnsupportedError, ExternalListFailedError],
  })
    .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
    .annotateMerge(
      annotations(
        "list",
        "List external sessions for the selected adapter",
        "Reads one metadata page in the already-open local Location. Does not restore or send. Keep exact-ID entry available.",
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
  sendEndpoint(
    "firstSendCapability",
    "first-send-capability",
    Destination,
    Capability,
    "Check external first-send capability",
    "Returns the current qualified policy for an eligible read-only wrapper without contacting the harness. False is not permission to use the normal composer.",
  ),
  sendEndpoint(
    "firstSendReview",
    "first-send-review",
    Draft,
    Review,
    "Review an exact external first-send draft",
    "Returns a process-local, short-lived review token and the frozen harness policy. This does not send anything.",
  ),
  sendEndpoint(
    "firstSendConfirm",
    "first-send-confirm",
    Confirm,
    Confirmation,
    "Confirm the reviewed external draft",
    "Requires the exact reviewed destination, text, and policy identity, then verifies the live peer before dispatch. Never retry an unknown attempt. No transcript or Stop control is provided.",
  ),
  sendEndpoint(
    "firstSendStatus",
    "first-send-status",
    Destination,
    Status,
    "Read the exact external first-send status",
    "Reads the durable outcome without contacting the harness. Unknown includes an in-flight or interrupted attempt; do not retry.",
  ),
  sendEndpoint(
    "sendCapability",
    "send-capability",
    Destination,
    SendCapability,
    "Check external send capability",
    "Returns the eligible next turn and qualified policy without contacting the harness. Later turns require a separate opt-in. If approvalMode is present, only clients that support that mode may request a review.",
  ),
  sendEndpoint(
    "sendReview",
    "send-review",
    SendDraft,
    SendReview,
    "Review an exact external message",
    "Returns a short-lived bearer review and a separate, non-authorizing attempt ID. Echo the advertised approvalMode if present; otherwise omit it. This does not send anything.",
  ),
  sendEndpoint(
    "sendConfirm",
    "send-confirm",
    SendConfirm,
    SendConfirmation,
    "Confirm an exact reviewed external message",
    "Verifies the reviewed turn, draft, and live policy before sending once. Only this response can include the bounded, unsaved reply text. Never retry an unknown attempt.",
  ),
  sendEndpoint(
    "sendStatus",
    "send-status",
    Destination,
    SendStatus,
    "Read the external send status",
    "Reads the durable outcome without contacting the harness. Recover a confirmation only from an acknowledgement of the exact turn and attempt ID. This endpoint never returns reply text.",
  ),
  sendEndpoint(
    "sendApprovalPending",
    "send-approval-pending",
    ApprovalAccess,
    Schema.Struct({ pending: Schema.NullOr(PendingApproval) }),
    "Read a live external command approval",
    "Returns the live command only to the initiating client with the approval token for this attempt. The required rejectEffect says whether denying refuses the command or stops the turn.",
  ),
  sendEndpoint(
    "sendApprovalReply",
    "send-approval-reply",
    ApprovalReply,
    Schema.Struct({ applied: Schema.Boolean }),
    "Reply to a live external command approval",
    "Selects Allow once or Deny for the exact live request. A stale or unauthorized reply does not consume it.",
  ),
] as const
