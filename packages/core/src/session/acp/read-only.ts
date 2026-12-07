import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { ClosedError, NotFoundError } from "../error.js"
import type { SessionSchema } from "../schema.js"
import { SessionTable } from "../sql.js"

// Event envelope metadata, not writable Session metadata. Replay restores the
// restriction even though the verified target is local to the original database.
export const creationMarker = "core/acp-external-read-only"

type DB = Database.Interface["db"]

export const hasRestriction = (marker: boolean, binding: string | null) => marker || binding !== null

export const isReadOnly = Effect.fnUntraced(function* (db: DB, sessionID: SessionSchema.ID) {
  const row = yield* db
    .select({ marker: SessionTable.external_read_only, binding: SessionTable.external_target })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row !== undefined && hasRestriction(row.marker, row.binding)
})

export const requireWritable = Effect.fnUntraced(function* (db: DB, sessionID: SessionSchema.ID) {
  if (yield* isReadOnly(db, sessionID)) return yield* new ClosedError({ sessionID })
})

// Operations without a ClosedError contract treat a read-only wrapper as
// unavailable for that operation. This does not hide it from get/list.
export const requireOrdinary = Effect.fnUntraced(function* (db: DB, sessionID: SessionSchema.ID) {
  if (yield* isReadOnly(db, sessionID)) return yield* new NotFoundError({ sessionID })
})
