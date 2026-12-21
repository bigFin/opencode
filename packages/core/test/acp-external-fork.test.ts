import { expect } from "bun:test"
import path from "node:path"
import { Provider } from "@opencode/schema/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Effect, Fiber, Schedule } from "effect"
import { Bus } from "../src/bus.js"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { KV } from "../src/kv.js"
import { Location } from "../src/location.js"
import { AbsolutePath } from "../src/schema.js"
import { Session } from "../src/session.js"
import { AcpBackend } from "../src/session/acp/backend.js"
import { forkSession } from "../src/session/acp/connection.js"
import { SessionAcpExternal } from "../src/session/acp/external.js"
import { SessionEvent } from "../src/session/event.js"
import { SessionMessage } from "../src/session/message.js"
import {
  accountContextToken,
  externalBindingKey,
  externalTargetKey,
  mappingKey,
  pendingKey,
  unsentSteerKey,
} from "../src/session/acp/mapping.js"
import { replaceHistory, snapshotKey, snapshotScope } from "../src/session/acp/snapshot.js"
import { SessionMessageTable } from "../src/session/sql.js"
import { Workspace } from "../src/workspace.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { testEffect } from "./lib/effect.js"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, KV.node, Database.node, Bus.node, Location.node]), [
    Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    Database.node.replace(Database.configured({ path: ":memory:" })),
  ]),
)

const agent = String.raw`
import fs from "node:fs"
import readline from "node:readline"
const append = (file, entry) => fs.appendFileSync(file, JSON.stringify(entry) + "\n")
append("spawn", process.pid)
if (process.env.OPENCODE_ACP_CODEMODE_BRIDGE !== undefined) throw Error("Unexpected Code Mode bridge marker")
const write = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
let initializeAfterPermission
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line)
  if (id === 77 && !method) {
    append("permission", result)
    initializeAfterPermission()
    return
  }
  append("rpc", { pid: process.pid, method, params })
  if (method === "initialize") {
    if (process.env.INIT === "exit") process.exit(2)
    const init = () => write(id, {
      protocolVersion: process.env.INIT === "v2" ? 2 : 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: {
        resume: {},
        fork: process.env.CAPABILITY ? JSON.parse(process.env.CAPABILITY) : undefined,
      } },
    })
    if (process.env.INIT === "pause") {
      const timer = setInterval(() => {
        if (!fs.existsSync("release-init")) return
        clearInterval(timer)
        init()
      }, 5)
      return
    }
    if (process.env.INIT === "permission") {
      initializeAfterPermission = init
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: {
        sessionId: "native-parent",
        toolCall: { toolCallId: "tool-1", title: "Read file" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      } }) + "\n")
      return
    }
    init()
    return
  }
  if (method !== "session/fork") throw Error("Unexpected method: " + method)
  if (process.env.CHILD === "hang") return
  if (process.env.CHILD === "disconnect") process.exit(2)
  write(id, { sessionId: process.env.CHILD === "numeric" ? 123 : process.env.CHILD })
})
`

const fixture = (listed = true) =>
  Effect.gen(function* () {
    const { path: cwd } = yield* tmpdirScoped()
    const script = path.join(cwd, "fork-agent.mjs")
    yield* Effect.promise(() => Bun.write(script, agent))
    const sessionId = "native-parent"
    const backendID = "fork-fixture"
    // A custom backend can return malformed data despite its declared interface.
    const discovery: { override?: unknown } = {}
    const state = {
      account: "alpha",
      unavailable: false,
      capability: "{}",
      child: "native-child",
      init: "ok",
      listings: 0,
    }
    const backend: AcpBackend.Descriptor = {
      id: backendID,
      name: "Recording harness",
      providerID: Provider.ID.make(backendID),
      command: [process.execPath, script],
      connect: async () => {
        throw new Error("Fork must not enter the writer transport")
      },
      loadTools: async () => {
        throw new Error("Fork must not load tools")
      },
      resolve: () => ({}),
      resolveAccount: () => ({
        key: state.account,
        unavailable: state.unavailable,
        env: {
          ...process.env,
          OPENCODE_ACP_CODEMODE_BRIDGE: "1",
          CAPABILITY: state.capability,
          CHILD: state.child,
          INIT: state.init,
        },
      }),
      listSessions: async () => {
        state.listings++
        return (discovery.override ?? {
          supportsList: true,
          nextCursor: "page-2",
          sessions: [
            { sessionId, cwd },
            { sessionId: "foreign", cwd: path.join(cwd, "other") },
            { sessionId: "", cwd },
            { sessionId: " \t ", cwd },
            { sessionId: 123, cwd },
            { sessionId: "bad-cwd", cwd: 42 },
            null,
          ],
        }) as Awaited<ReturnType<NonNullable<AcpBackend.Descriptor["listSessions"]>>>
      },
    }
    const location = yield* Location.Service
    const backendLayer = AcpBackend.layer([backend])
    const here = { ...location, directory: AbsolutePath.make(cwd) }
    const scoped = <A, E, R>(effect: Effect.Effect<A, E, R>, inLocation = here) =>
      effect.pipe(Effect.provideService(Location.Service, inLocation), Effect.provide(backendLayer))
    const list = scoped(SessionAcpExternal.listExternalSessions({ backendID }))
    const open = (id = sessionId) => scoped(SessionAcpExternal.openExternalSession({ backendID, sessionId: id }))
    if (listed) yield* list
    const parent = yield* open()
    const id = parent.session.id
    const request = (accountContext?: string) =>
      SessionAcpExternal.forkExternalSession({ sessionID: id, accountContext })
    const fork = scoped(request())
    const read = <T>(filename: string) =>
      Effect.promise(async () => {
        const file = Bun.file(path.join(cwd, filename))
        return (await file.exists())
          ? (await file.text())
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as T)
          : []
      })
    const log = read<{ pid: number; method: string; params: unknown }>("rpc")
    const spawned = read<number>("spawn")
    const permissions = read<unknown>("permission")
    const kv = yield* KV.Service
    const sessions = yield* Session.Service
    const { db } = yield* Database.Service
    const messages = (sessionID = id) =>
      db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie)
    const target = externalTargetKey(backendID, cwd, sessionId, state.account)
    return {
      state,
      discovery,
      parent,
      id,
      sessionId,
      target,
      backendID,
      cwd,
      here,
      location,
      list,
      open,
      fork,
      request,
      scoped,
      log,
      spawned,
      permissions,
      kv,
      sessions,
      db,
      messages,
    }
  })

it.live("fork sends only initialize and session/fork and attaches a fresh independent wrapper", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const bus = yield* Bus.Service
    const inboxID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID: f.id,
      inboxID,
      item: { type: "user", delivery: "steer", payload: { text: "Only on the parent" } },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: f.id, inboxID })
    const messages = yield* f.messages()
    expect(messages).toHaveLength(1)
    const parent = yield* f.sessions.get(f.id)
    const binding = {
      backendID: f.backendID,
      providerID: Provider.ID.make(f.backendID),
      cwd: f.cwd,
      sessionId: f.sessionId,
      accountKey: "alpha",
      listed: true,
    }
    const checkpoint = { sessionId: f.sessionId, cursor: "parent-only", accountKey: "alpha" }
    yield* f.kv.set(mappingKey(f.id, f.backendID), checkpoint)
    yield* replaceHistory(f.kv, f.id, snapshotScope(binding), f.target, {
      version: 1,
      entries: [{ type: "user", text: "parent history" }],
    })
    const snapshot = yield* f.kv.get(snapshotKey(f.id))
    expect(snapshot).toBeDefined()
    const child = yield* f.scoped(f.request(accountContextToken(f.backendID, "alpha")))
    expect(child).toMatchObject({ created: true, externalSessionId: "native-child", backendID: f.backendID })
    expect(child.session.id).not.toBe(f.id)
    expect(child.session.parentID).toBeUndefined()
    expect(child.session.location).toEqual(parent.location)
    expect(yield* f.sessions.get(f.id)).toEqual(parent)
    expect(yield* f.kv.get(externalBindingKey(f.id))).toEqual(binding)
    expect(yield* f.kv.get(f.target)).toBe(f.id)
    expect(yield* f.kv.get(mappingKey(f.id, f.backendID))).toEqual(checkpoint)
    expect(yield* f.kv.get(snapshotKey(f.id))).toEqual(snapshot)
    expect(yield* f.messages()).toEqual(messages)
    const childBinding = yield* f.kv.get(externalBindingKey(child.session.id))
    const { listed: _, ...scope } = binding
    expect(childBinding).toEqual({ ...scope, sessionId: child.externalSessionId })
    expect(childBinding).not.toHaveProperty("listed")
    expect(yield* f.kv.get(externalTargetKey(f.backendID, f.cwd, child.externalSessionId, "alpha"))).toBe(
      child.session.id,
    )
    expect(yield* f.kv.get(snapshotKey(child.session.id))).toBeUndefined()
    expect(yield* f.kv.get(mappingKey(child.session.id, f.backendID))).toBeUndefined()
    expect(yield* f.kv.get(pendingKey(child.session.id))).toBeUndefined()
    expect(yield* f.kv.get(unsentSteerKey(child.session.id))).toBeUndefined()
    expect(yield* f.messages(child.session.id)).toEqual([])
    expect((yield* f.open(child.externalSessionId)).session.id).toBe(child.session.id)
    const calls = yield* f.log
    expect(calls.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { method: "session/fork", params: { cwd: f.cwd, sessionId: f.sessionId, mcpServers: [] } },
    ])
    expect(yield* f.spawned).toEqual([calls[0]!.pid])
    expect(() => process.kill(calls[0]!.pid, 0)).toThrow(/ESRCH|No such process/i)
    expect(yield* f.kv.get(SessionAcpExternal.leaseKey(f.target))).toBeUndefined()
  }),
)

for (const [capability, init, tag, message] of [
  ["", "ok", "ForkUnsupportedError", "does not support ACP session fork"],
  ["true", "ok", "BackendUnavailableError", "Malformed ACP session fork capability"],
  ["null", "ok", "BackendUnavailableError", "Malformed ACP session fork capability"],
  ['"yes"', "ok", "BackendUnavailableError", "Malformed ACP session fork capability"],
  ["[]", "ok", "BackendUnavailableError", "Malformed ACP session fork capability"],
  ["{}", "v2", "BackendUnavailableError", "protocol version 1"],
  ["{}", "exit", "BackendUnavailableError", "before dispatch"],
] as const) {
  it.live(`fork negotiates before sending it: ${JSON.stringify({ capability, init })}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      Object.assign(f.state, { capability, init })
      const error = yield* Effect.flip(f.fork)
      expect(error._tag).toBe(`SessionAcpExternal.${tag}`)
      expect(error.message).toContain(message)
      expect((yield* f.log).map((call) => call.method)).toEqual(["initialize"])
      expect((yield* f.sessions.list()).data.map((s) => s.id)).toEqual([f.id])
      expect(yield* f.kv.get(SessionAcpExternal.leaseKey(f.target))).toBeUndefined()
    }),
  )
}

it.live("rejects wrong scope, ownership, account and unverified source before launching", () =>
  Effect.gen(function* () {
    const f = yield* fixture(false)
    expect((yield* Effect.flip(f.fork)).message).toContain("scope unconfirmed")
    yield* f.list
    expect((yield* Effect.flip(f.scoped(f.request(), f.location))).message).toContain("scope or ownership")
    const workspace = { ...f.here, workspaceID: Workspace.ID.make("wrk_other") }
    expect((yield* Effect.flip(f.scoped(f.request(), workspace))).message).toContain("scope or ownership")
    expect(yield* Effect.flip(f.scoped(f.request("old context")))).toBeInstanceOf(
      SessionAcpExternal.AccountContextMismatchError,
    )
    f.state.account = "beta"
    expect(yield* Effect.flip(f.fork)).toBeInstanceOf(SessionAcpExternal.AccountContextMismatchError)
    f.state.account = "alpha"
    yield* f.kv.remove(f.target)
    expect((yield* Effect.flip(f.fork)).message).toContain("scope or ownership")
    expect(yield* f.spawned).toEqual([])
  }),
)

it.live("custom list results cannot leak foreign or malformed rows or produce false scope evidence", () =>
  Effect.gen(function* () {
    const f = yield* fixture(false)
    const foreign = yield* f.open("foreign")
    const page = yield* f.list
    expect(page).toEqual({
      supportsList: true,
      sessions: [{ cwd: f.cwd, sessionId: f.sessionId }],
      nextCursor: "page-2",
      accountContext: accountContextToken(f.backendID, "alpha"),
    })
    expect(yield* f.kv.get(externalBindingKey(f.id))).toMatchObject({ listed: true })
    expect(yield* f.kv.get(externalBindingKey(foreign.session.id))).not.toHaveProperty("listed")
    expect(yield* f.spawned).toEqual([])
  }),
)

for (const [name, supportsList, row] of [
  ["unsupported with rows", false, (cwd: string) => ({ cwd })],
  ["numeric title", true, (cwd: string) => ({ cwd, title: 17 })],
  ["numeric updatedAt", true, (cwd: string) => ({ cwd, updatedAt: 123 })],
  ["relative cwd", true, (cwd: string) => ({ cwd: path.relative(process.cwd(), cwd) })],
] as const) {
  it.live(`discovery ignores ${name} for existing and future bindings`, () =>
    Effect.gen(function* () {
      const f = yield* fixture(false)
      f.discovery.override = {
        supportsList,
        nextCursor: "page-2",
        sessions: [f.sessionId, "opened-after-list"].map((sessionId) => ({ sessionId, ...row(f.cwd) })),
      }
      const page = yield* f.list
      const later = yield* f.open("opened-after-list")
      expect(yield* f.kv.get(externalBindingKey(f.id))).not.toHaveProperty("listed")
      expect(yield* f.kv.get(externalBindingKey(later.session.id))).not.toHaveProperty("listed")
      expect(page).toEqual({
        supportsList,
        sessions: [],
        nextCursor: supportsList ? "page-2" : undefined,
        accountContext: accountContextToken(f.backendID, "alpha"),
      })
      expect((yield* Effect.flip(f.fork)).message).toContain("scope unconfirmed")
      expect(yield* f.spawned).toEqual([])
    }),
  )
}
it.live("an unavailable account blocks listing, open, history, sync and fork without launching", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.state.unavailable = true
    expect((yield* Effect.flip(f.list)).message).toContain("account is unavailable")
    expect((yield* Effect.flip(f.open())).message).toContain("account is unavailable")
    expect((yield* Effect.flip(f.open("another"))).message).toContain("account is unavailable")
    for (const sync of [false, true]) {
      const history = yield* f.scoped(SessionAcpExternal.history(f.id, sync)).pipe(Effect.flip)
      expect(history).toBeInstanceOf(SessionAcpExternal.AccountContextMismatchError)
      expect(history.message).toContain("account is unavailable")
    }
    expect(yield* Effect.flip(f.fork)).toBeInstanceOf(SessionAcpExternal.AccountContextMismatchError)
    expect(f.state.listings).toBe(1)
    expect(yield* f.spawned).toEqual([])
    expect((yield* f.sessions.list()).data.map((s) => s.id)).toEqual([f.id])
  }),
)

for (const child of ["native-parent", " \t ", "", "numeric", "disconnect"]) {
  it.live(`does not retry or attach on an unknown fork outcome: ${JSON.stringify(child)}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture()
      f.state.child = child
      expect((yield* Effect.flip(f.fork)).message).toContain("outcome unknown")
      expect((yield* f.log).map((call) => call.method)).toEqual(["initialize", "session/fork"])
      expect((yield* f.sessions.list()).data.map((s) => s.id)).toEqual([f.id])
    }),
  )
}

it.live("a claimed child ID is not reused and a claim race rolls back the new wrapper", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const existing = yield* f.open("existing")
    f.state.child = existing.externalSessionId
    const duplicate = yield* Effect.flip(f.fork)
    expect(duplicate.message).toContain('created external session "existing", but local attachment failed')
    expect(duplicate.message).toContain("already claimed")
    expect(yield* f.sessions.get(existing.session.id)).toEqual(existing.session)

    f.state.child = "raced-child"
    const target = externalTargetKey(f.backendID, f.cwd, f.state.child, "alpha")
    const created: string[] = []
    const race = yield* Effect.flip(
      f.fork.pipe(
        Effect.provideService(Session.Service, {
          ...f.sessions,
          create: (input, options) =>
            // Another writer won after the preflight check, before the create transaction.
            f.kv.set(target, existing.session.id).pipe(
              Effect.andThen(
                f.sessions.create(input, {
                  ...options,
                  commit: (id) => {
                    created.push(id)
                    return options?.commit?.(id) ?? Effect.void
                  },
                }),
              ),
            ),
        }),
      ),
    )
    expect(race.message).toContain('created external session "raced-child", but local attachment failed')
    expect(race.message).toContain("manually instead of forking again")
    expect(created).toHaveLength(1)
    expect(yield* f.kv.get(externalBindingKey(created[0]!))).toBeUndefined()
    expect(yield* f.kv.get(target)).toBe(existing.session.id)
    expect((yield* f.sessions.list()).data.map((s) => s.id).sort()).toEqual([f.id, existing.session.id].sort())
    expect((yield* f.log).map((call) => call.method)).toEqual([
      "initialize",
      "session/fork",
      "initialize",
      "session/fork",
    ])
  }),
)

it.live("a writer lease, unconfirmed exit and both kinds of input recovery block fork", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const busy = (message: string) => new Error(message)
    const reaped = Promise.withResolvers<void>()
    const key = SessionAcpExternal.leaseKey(f.target)
    yield* Effect.acquireUseRelease(
      SessionAcpExternal.acquireTargetLease(f.db, f.target, busy),
      (lease) =>
        Effect.gen(function* () {
          expect((yield* Effect.flip(f.fork)).message).toContain("target is busy")
          yield* Effect.promise(() => lease.onSpawn(process.pid))
          SessionAcpExternal.fenceExit(f.target, Object.assign(new Error("not confirmed"), { reaped: reaped.promise }))
        }),
      (lease) => lease.release,
    )
    try {
      expect(yield* f.kv.get(key)).toMatchObject({ child: process.pid })
      expect((yield* Effect.flip(f.fork)).message).toContain("exit is unconfirmed")
    } finally {
      reaped.resolve()
    }
    yield* f.kv
      .get(key)
      .pipe(
        Effect.repeat({ until: (row) => row === undefined, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("2 seconds"),
      )
    for (const recovery of [pendingKey(f.id), unsentSteerKey(f.id)]) {
      yield* f.kv.set(recovery, { malformed: true })
      expect((yield* Effect.flip(f.fork)).message).toContain("input recovery is unresolved")
      yield* f.kv.remove(recovery)
    }
    expect(yield* f.spawned).toEqual([])
    expect((yield* f.fork).created).toBe(true)
  }),
)

it.live("aborting after dispatch joins real process exit before releasing the SQLite lease", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.state.child = "hang"
    const fiber = yield* Effect.forkChild(f.fork)
    const calls = yield* f.log.pipe(
      Effect.repeat({ until: (rows) => rows.length === 2, schedule: Schedule.spaced("5 millis") }),
      Effect.timeout("2 seconds"),
    )
    const pid = calls[1]!.pid
    expect(calls[1]!.method).toBe("session/fork")
    expect(yield* f.kv.get(SessionAcpExternal.leaseKey(f.target))).toMatchObject({ child: pid })
    expect((yield* Effect.flip(f.fork)).message).toContain("target is busy")
    expect(() => process.kill(pid, 0)).not.toThrow()
    yield* Fiber.interrupt(fiber)
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH|No such process/i)
    expect(yield* f.kv.get(SessionAcpExternal.leaseKey(f.target))).toBeUndefined()
    expect(yield* f.log).toEqual(calls)
    expect((yield* f.sessions.list()).data.map((s) => s.id)).toEqual([f.id])
  }),
)
it.live("fork denies harness permission requests even before initialization completes", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.state.init = "permission"
    expect((yield* f.fork.pipe(Effect.timeout("2 seconds"))).created).toBe(true)
    expect(yield* f.permissions).toEqual([{ outcome: { outcome: "cancelled" } }])
    expect((yield* f.log).map((entry) => entry.method)).toEqual(["initialize", "session/fork"])
  }),
)

it.live("rechecks the active account after initialize and does not dispatch a stale fork", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    f.state.init = "pause"
    const fiber = yield* Effect.forkChild(f.fork)
    yield* f.log.pipe(
      Effect.repeat({ until: (calls) => calls.length === 1, schedule: Schedule.spaced("5 millis") }),
      Effect.timeout("2 seconds"),
    )
    f.state.account = "beta"
    yield* Effect.promise(() => Bun.write(path.join(f.cwd, "release-init"), "go"))
    expect(yield* Effect.flip(Fiber.join(fiber))).toBeInstanceOf(SessionAcpExternal.AccountContextMismatchError)
    expect((yield* f.log).map((entry) => entry.method)).toEqual(["initialize"])
    expect(yield* f.kv.get(SessionAcpExternal.leaseKey(f.target))).toBeUndefined()
  }),
)

it.live("attaches the fork inside the source's explicit workspace", () =>
  Effect.gen(function* () {
    const f = yield* fixture(false)
    const workspaceID = Workspace.ID.make("wrk_fork_scope")
    const here = { ...f.here, workspaceID }
    yield* f.scoped(SessionAcpExternal.listExternalSessions({ backendID: f.backendID }), here)
    const parent = yield* f.scoped(
      SessionAcpExternal.openExternalSession({ backendID: f.backendID, sessionId: f.sessionId }),
      here,
    )
    const child = yield* f.scoped(SessionAcpExternal.forkExternalSession({ sessionID: parent.session.id }), here)
    expect(child.session.location).toEqual(parent.session.location)
    expect(child.session.location.workspaceID).toBe(workspaceID)
    expect(yield* f.kv.get(externalTargetKey(f.backendID, f.cwd, child.externalSessionId, "alpha", workspaceID))).toBe(
      child.session.id,
    )
    expect(yield* f.kv.get(externalTargetKey(f.backendID, f.cwd, child.externalSessionId, "alpha"))).toBeUndefined()
  }),
)

it.live("a transport deadline after dispatch returns unknown only after the child is reaped", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const controller = new AbortController()
    const task = forkSession(
      [process.execPath, path.join(f.cwd, "fork-agent.mjs")],
      f.cwd,
      f.sessionId,
      controller.signal,
      {
        env: { ...process.env, INIT: "ok", CAPABILITY: "{}", CHILD: "hang" },
        onSpawn: async () => {},
        verify: async () => {},
      },
    )
    yield* Effect.gen(function* () {
      const calls = yield* f.log.pipe(
        Effect.repeat({ until: (rows) => rows.length === 2, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("2 seconds"),
      )
      expect(calls[1]!.method).toBe("session/fork")
      const deadline = AbortSignal.timeout(10)
      deadline.addEventListener("abort", () => controller.abort(deadline.reason), { once: true })
      const outcome = yield* Effect.promise(() => task)
      expect(outcome).toMatchObject({ status: "unknown", cause: { name: "TimeoutError" } })
      expect(() => process.kill(calls[1]!.pid, 0)).toThrow(/ESRCH|No such process/i)
      expect(yield* f.log).toEqual(calls)
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          controller.abort()
          await task
        }),
      ),
    )
  }),
)
