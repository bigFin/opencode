import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Exit, Layer } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { App } from "../src/app.js"
import { Bus } from "../src/bus.js"
import { CodeModeRepl } from "../src/codemode/repl.js"
import { Database } from "../src/database/database.js"
import { EventSequenceTable, EventTable } from "../src/event/sql.js"
import { Instance } from "../src/instance/service.js"
import { Location } from "../src/location.js"
import { Project } from "../src/project.js"
import { ProjectTable } from "../src/project/sql.js"
import { AbsolutePath } from "../src/schema.js"
import type { Peer } from "../src/session/acp/backend.js"
import { openExisting } from "../src/session/acp/open-existing.js"
import { creationMarker, isReadOnly } from "../src/session/acp/read-only.js"
import { exactTargetKey } from "../src/session/acp/receipt.js"
import { SessionEvent } from "../src/session/event.js"
import { SessionExecution } from "../src/session/execution.js"
import { SessionInbox } from "../src/session/inbox.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionSchema } from "../src/session/schema.js"
import { Session } from "../src/session/session.js"
import { SessionTable } from "../src/session/sql.js"
import { SessionStore } from "../src/session/store.js"
import { hostEnvironmentLayer } from "./fixture/environment.js"
import { tempGlobalLayer } from "./fixture/global.js"
import { location } from "./fixture/location.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { it, testEffect } from "./lib/effect.js"
import { Workspace } from "@opencode/schema/workspace"
import { join } from "node:path"

const infrastructure = (file?: string) =>
  Layer.mergeAll(
    hostEnvironmentLayer,
    LayerNode.compile(
      LayerNode.group([
        App.node,
        Bus.node,
        CodeModeRepl.node,
        Database.node,
        FSUtil.node,
        SessionInbox.node,
        SessionProjector.node,
        SessionStore.node,
      ]),
      {
        replacements: [
          Bus.node.replace(Bus.configured({ persist: true })),
          Global.node.replace(tempGlobalLayer),
          ...(file ? [Database.node.replace(Database.configured({ path: file }))] : []),
        ],
      },
    ),
  )
const run = testEffect(infrastructure())
const directory = AbsolutePath.make("/project")
const ref = Location.Ref.make({ directory })
const sessionId = "Opaque:Case/001 "

const project = Effect.fnUntraced(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  return db
})

function recording(beforeClose?: () => Promise<unknown>) {
  const calls: unknown[] = []
  const backend: Parameters<typeof openExisting>[0]["backend"] = {
    id: "fixture",
    connectExisting: async (cwd, _client, _signal, sessionId) => {
      calls.push([cwd, sessionId])
      return {
        sessionId,
        image: false,
        closed: new Promise<void>(() => {}),
        close: async () => {
          await beforeClose?.()
          calls.push("closed")
        },
        cancel: async () => {},
        prompt: async () => {
          throw new Error("Opening must not prompt")
        },
      } satisfies Peer
    },
  }
  const open = (id = sessionId, placement = ref) =>
    openExisting({ backend, sessionId: id }).pipe(Effect.provideService(Location.Service, location(placement)))
  return { backend, calls, open }
}

function createData(id: SessionSchema.ID) {
  return { sessionID: id, slug: "wrapper-test", projectID: Project.ID.global, location: ref, version: "test" }
}

it.live("opens concurrent exact requests once and reuses the binding after reopening SQLite", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const file = join(tmp.path, "wrapper.db")
    const first = recording()
    const opened = yield* Effect.gen(function* () {
      const db = yield* project()
      const alias = { ...ref, directory: AbsolutePath.make("/project/child/..") }
      const results = yield* Effect.all([first.open(), first.open(sessionId, alias)], { concurrency: "unbounded" })
      expect(results[0]).toEqual(results[1])
      expect(results[0].sessionID).not.toBe(sessionId)
      expect(first.calls).toEqual([[directory, sessionId], "closed"])
      expect(
        yield* db
          .select({
            id: SessionTable.id,
            marker: SessionTable.external_read_only,
            target: SessionTable.external_target,
          })
          .from(SessionTable)
          .all(),
      ).toEqual([{ id: results[0].sessionID, marker: true, target: exactTargetKey(results[0].target) }])
      expect(yield* db.select().from(EventTable).all()).toHaveLength(1)
      return results[0]
    }).pipe(Effect.provide(infrastructure(file)), Effect.scoped)
    const fresh = recording()
    const reopened = yield* fresh.open().pipe(Effect.provide(infrastructure(file)), Effect.scoped)
    expect(reopened).toEqual(opened)
    expect(fresh.calls).toEqual([])
  }),
)

run.live("separates opaque IDs and workspace identity; a busy or blank target creates nothing", () =>
  Effect.gen(function* () {
    const db = yield* project()
    const { open, backend } = recording()
    const opened = yield* Effect.all([
      open(),
      open(sessionId.trim()),
      open(sessionId.toLowerCase()),
      open(sessionId, { ...ref, workspaceID: Workspace.ID.make("wrk_fixture") }),
    ])
    expect(new Set(opened.map((value) => value.sessionID)).size).toBe(4)
    const refused = yield* openExisting({
      backend: {
        ...backend,
        connectExisting: async () => {
          throw new Error("Session is busy")
        },
      },
      sessionId: "busy",
    }).pipe(Effect.provideService(Location.Service, location(ref)), Effect.exit)
    expect(Exit.isFailure(refused)).toBe(true)
    expect(Exit.isFailure(yield* open(" \t").pipe(Effect.exit))).toBe(true)
    expect(yield* db.select().from(SessionTable).all()).toHaveLength(4)
    expect(yield* db.select().from(EventTable).all()).toHaveLength(4)
  }),
)

run.live("rolls back the losing Created and returns the binding committed during verification", () =>
  Effect.gen(function* () {
    const db = yield* project()
    const bus = yield* Bus.Service
    const winner = SessionSchema.ID.create()
    const fixture = recording(() =>
      Effect.runPromise(
        bus.publish(SessionEvent.Created, createData(winner), {
          metadata: { [creationMarker]: true },
          commit: () =>
            db
              .update(SessionTable)
              .set({
                external_target: exactTargetKey({ directory, backendID: "fixture", sessionId }),
              })
              .where(eq(SessionTable.id, winner))
              .run()
              .pipe(Effect.asVoid, Effect.orDie),
        }),
      ),
    )
    expect((yield* fixture.open()).sessionID).toBe(winner)
    expect(yield* db.select({ id: SessionTable.id }).from(SessionTable).all()).toEqual([{ id: winner }])
    expect(yield* db.select({ id: EventTable.aggregate_id }).from(EventTable).all()).toEqual([{ id: winner }])
    expect(yield* db.select({ id: EventSequenceTable.aggregate_id }).from(EventSequenceTable).all()).toEqual([
      { id: winner },
    ])
  }),
)

run.live("replay without local binding is visible but cannot admit work or mutate its transcript", () =>
  Effect.gen(function* () {
    const db = yield* project()
    const bus = yield* Bus.Service
    const { sessionID } = yield* recording().open()
    const stored = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, sessionID)).get()
    if (!stored) throw new Error("Missing Created event")
    yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run()
    yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, sessionID)).run()
    yield* bus.replay({ ...stored, aggregateID: stored.aggregate_id })
    const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
    expect(row?.external_target).toBeNull()
    expect(row?.external_read_only).toBe(true)
    expect(yield* isReadOnly(db, sessionID)).toBe(true)
    const sessions = yield* Session.make().pipe(
      Effect.provideService(
        Instance.Service,
        Instance.Service.of({ provide: () => () => Effect.die("unexpected Location acquisition") }),
      ),
      Effect.provide(SessionExecution.noopLayer),
    )
    const bound = sessions.forSession(sessionID)
    expect((yield* bound.get()).id).toBe(sessionID)
    for (const refused of [
      bound.prompt({ text: "blocked" }).pipe(Effect.flip),
      bound.shell({ command: "must not launch" }).pipe(Effect.flip),
      bound.compact({}).pipe(Effect.flip),
    ])
      expect(yield* refused).toMatchObject({ _tag: "Session.ClosedError" })
    expect(yield* bound.synthetic({ text: "blocked" }).pipe(Effect.flip)).toMatchObject({
      _tag: "Session.NotFoundError",
    })
    expect(yield* bound.rename({ title: "blocked" }).pipe(Effect.flip)).toMatchObject({
      _tag: "Session.NotFoundError",
    })
    expect(
      Exit.isFailure(yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "blocked" }).pipe(Effect.exit)),
    ).toBe(true)
    const store = yield* SessionStore.Service
    expect(yield* store.context(sessionID)).toEqual([])
    expect(yield* bound.inbox()).toEqual([])
    expect(yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, sessionID)).all()).toHaveLength(1)

    const ordinary = SessionSchema.ID.create()
    yield* bus.publish(SessionEvent.Created, createData(ordinary))
    const handle = sessions.forSession(ordinary)
    yield* handle.rename({ title: "Ordinary session" })
    yield* handle.synthetic({ text: "Allowed", resume: false })
    expect((yield* handle.get()).title).toBe("Ordinary session")
    expect(yield* handle.inbox()).toHaveLength(1)
  }),
)
