import { and, eq, sql } from "drizzle-orm"
import { Data, Effect } from "effect"
import path from "node:path"
import { App } from "../../app.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { RelativePath } from "../../schema.js"
import { Slug } from "../../util/slug.js"
import { SessionEvent } from "../event.js"
import { SessionSchema } from "../schema.js"
import { SessionTable } from "../sql.js"
import { type ExistingVerifier, verifyExistingBinding } from "./peer.js"
import { creationMarker } from "./read-only.js"
import { exactTargetKey } from "./receipt.js"
import { RestoreRejection } from "./restore-rejection.js"

class TargetTaken extends Data.TaggedError("SessionAcp.TargetTaken") {}

const opens = KeyedMutex.makeUnsafe<string>()

// Internal opener only. Callers must supply a configured descriptor resolved
// for the current local Location, never an executable or model from a client.
export const openExisting = Effect.fn("SessionAcp.openExisting")(function* (input: {
  readonly backend: ExistingVerifier
  readonly sessionId: string
  readonly modelID?: string
}) {
  const location = yield* Location.Service
  const environment = yield* Environment.Service
  if (!environment.local || (input.backend.verifyRead && location.workspaceID !== undefined))
    return yield* Effect.fail(new Error("ACP external restore is unavailable"))
  const ref = LocationServiceMap.canonical(
    Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  )
  const target = {
    directory: ref.directory,
    workspaceID: ref.workspaceID,
    backendID: input.backend.id,
    sessionId: input.sessionId,
  }
  const key = yield* Effect.try(() => exactTargetKey(target))
  const app = yield* App.Service
  const bus = yield* Bus.Service
  const { db } = yield* Database.Service
  const find = db
    .select({ sessionID: SessionTable.id })
    .from(SessionTable)
    .where(and(eq(SessionTable.external_target, key), eq(SessionTable.external_read_only, true)))
    .get()
    .pipe(Effect.orDie)

  return yield* opens.withLock(key)(
    Effect.gen(function* () {
      if (!(input.backend.verifyRead || input.backend.connectExisting))
        return yield* Effect.fail(new RestoreRejection("unsupported", "No qualified external-session opener"))
      const existing = yield* find
      if (existing) return { ...existing, target }
      yield* Effect.tryPromise({
        try: (signal) => verifyExistingBinding(input.backend, { ...target, cwd: ref.directory }, input.modelID, signal),
        catch: (cause) => (cause instanceof RestoreRejection ? cause : new Error("ACP verification failed", { cause })),
      })
      const sessionID = SessionSchema.ID.create()
      const winner = yield* bus
        .publish(
          SessionEvent.Created,
          {
            sessionID,
            slug: Slug.create(),
            title: "External session",
            version: app.version,
            projectID: location.project.id,
            location: ref,
            subpath: RelativePath.make(path.relative(location.project.directory, ref.directory).replaceAll("\\", "/")),
          },
          {
            location: ref,
            metadata: { [creationMarker]: true },
            commit: () =>
              Effect.gen(function* () {
                // A competing host's unique key rolls back the entire Created publication.
                const assigned = yield* db
                  .get(
                    sql`
                  UPDATE OR IGNORE session_v2 SET external_target = ${key}
                  WHERE id = ${sessionID} AND external_read_only = 1
                  RETURNING id
                `,
                  )
                  .pipe(Effect.orDie)
                if (!assigned) return yield* new TargetTaken()
              }),
          },
        )
        .pipe(
          Effect.as({ sessionID }),
          Effect.catchTag("SessionAcp.TargetTaken", () =>
            find.pipe(
              Effect.flatMap((winner) =>
                winner ? Effect.succeed(winner) : Effect.fail(new Error("ACP wrapper binding did not commit")),
              ),
            ),
          ),
        )
      return { ...winner, target }
    }),
  )
})
