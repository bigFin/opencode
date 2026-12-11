import { expect, spyOn } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { codexBackend } from "@opencode/core/session/acp/codex"
import { Context, Effect, Fiber } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const adapterID = "codex-acp"
const endpoint = "/api/experimental/external-session"
const canary = "synthetic-server-only"
const flags = {
  external_session_restore: true,
  external_session_list: true,
  codex_acp_restore: true,
  external_session_first_send: true,
  external_session_approvals: true,
  external_session_multi_turn: true,
  codex_acp_first_send: true,
  antigravity: false,
}
const test = process.platform === "win32" ? it.live.skip : it.live // POSIX launchers and private file modes.
const fixture = Effect.gen(function* () {
  const { path: root } = yield* tmpdirScoped()
  const profile = path.join(root, "private profile")
  const config = path.join(profile, "codex", "config.toml")
  const binary = path.join(root, "fake codex binary")
  const listing = path.join(root, "list")
  const restore = path.join(root, "restore")
  const writer = path.join(root, "writer")
  const agent = path.join(import.meta.dir, "fixture", "codex-operator-agent.ts")
  const setConfig = (value: string) => Effect.promise(() => writeFile(config, value, { mode: 0o600 }))
  yield* Effect.promise(async () => {
    await mkdir(profile, { mode: 0o700 })
    await mkdir(path.dirname(config))
    await writeFile(binary, "#!/bin/sh\nexit 99\n", { mode: 0o700 })
    for (const [role, file] of Object.entries({ listing, restore, writer })) {
      await writeFile(
        file,
        `#!/bin/sh\nexec "${process.execPath}" "${agent}" "${role}" "\${OPENCODE_CODEX_TEST_CANARY-unset}" "$@"\n`,
        { mode: 0o700 },
      )
    }
  })
  yield* setConfig("[fixture]\nvalue = 1\n")
  const host = yield* serveRoutes({
    database: { path: ":memory:" },
    config: { directory: root, claude: false },
    models: { fetch: false },
    fs: { filewatcher: false },
    app: { channel: "local" },
  })
  const project = Effect.fnUntraced(function* (name: string, without?: keyof typeof flags) {
    const directory = path.join(root, name)
    yield* Effect.promise(async () => {
      await mkdir(directory)
      await Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          experimental: { all_flags: true, ...flags, ...(without && { [without]: undefined }) },
          providers: { [adapterID]: { package: "" } },
        }),
      )
    })
    yield* host.pluginsLoaded(directory)
    const call = (route = "", input?: object) =>
      Effect.promise(async () => {
        const url = new URL(`${endpoint}${route}`, "http://opencode.local")
        url.searchParams.set("directory", directory)
        const response = await host.fetch(
          url,
          input && {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
          },
        )
        return { status: response.status, body: await response.json() }
      })
    const wire = Effect.promise(async () => {
      const file = Bun.file(path.join(directory, "codex-operator-wire.ndjson"))
      return (await file.exists())
        ? (await file.text())
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : []
    })
    return {
      directory,
      call,
      wire,
      open: (externalSessionID: string) => call("/open", { adapterID, externalSessionID }),
      mode: (mode: string) => Effect.promise(() => Bun.write(path.join(directory, "codex-operator-mode"), mode)),
    }
  })
  const env = {
    OPENCODE_CODEX_SCOPED_RESTORE_PATH: restore,
    OPENCODE_CODEX_BINARY_PATH: binary,
    OPENCODE_CODEX_PROFILE_PATH: profile,
    OPENCODE_CODEX_WRITER_LAUNCHER_PATH: writer,
    OPENCODE_CODEX_WRITER_POLICY: undefined,
    OPENCODE_CODEX_INTERACTIVE_APPROVALS: undefined,
    OPENCODE_CODEX_ACP_PATH: undefined,
    OPENCODE_CODEX_TEST_CANARY: canary,
    OPENCODE_FLAGS: undefined,
  }
  const connectClient = () =>
    OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign((url: URL | RequestInfo, init?: RequestInit) => host.fetch(String(url), init), {
        preconnect() {},
      }),
    }).experimental.externalSession
  return { env, project, profile, config, setConfig, binary, listing, restore, writer, root, connectClient, host }
})

test("qualifies listing and exact open independently, and launches scoped verification with only explicit argv", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* withEnv(f.env, () =>
      Effect.gen(function* () {
        const p = yield* f.project("browse-and-restore")
        const catalog = (listing: boolean, exactID: boolean) => ({
          status: 200,
          body: { data: { adapters: [{ id: adapterID, name: "Codex ACP", listing, exactID }] } },
        })
        const absent = { status: 200, body: { data: { adapters: [] } } }
        const externalSessionID = "owned:exact"
        const listingOnly = { OPENCODE_CODEX_SCOPED_RESTORE_PATH: undefined, OPENCODE_CODEX_ACP_PATH: f.listing }
        const refused = { status: 409, body: { reason: "unsupported" } }
        yield* withEnv({ OPENCODE_CODEX_SCOPED_RESTORE_PATH: undefined }, () =>
          Effect.gen(function* () {
            expect(yield* p.call()).toMatchObject(absent)
            expect(yield* p.open(externalSessionID)).toMatchObject({
              status: 404,
              body: { reason: "adapter-unavailable" },
            })
          }),
        )
        yield* withEnv(listingOnly, () =>
          Effect.gen(function* () {
            expect(yield* p.call()).toMatchObject(catalog(true, false))
            expect(yield* p.open(externalSessionID)).toMatchObject(refused)
            expect(yield* p.wire).toEqual([])
            expect(yield* p.call("/list", { adapterID })).toMatchObject({
              status: 200,
              body: { data: { sessions: [{ externalSessionID: "owned:listed" }] } },
            })
            expect((yield* p.wire)[0]).toEqual({ role: "listing", shellCanary: canary, canary, args: [] })
          }),
        )

        const restoreLink = f.restore + "-symlink"
        const profileLink = f.profile + "-symlink"
        yield* Effect.promise(() => Promise.all([symlink(f.restore, restoreLink), symlink(f.profile, profileLink)]))
        for (const invalid of [
          { OPENCODE_CODEX_SCOPED_RESTORE_PATH: restoreLink },
          { OPENCODE_CODEX_SCOPED_RESTORE_PATH: path.relative(process.cwd(), f.restore) },
          { OPENCODE_CODEX_SCOPED_RESTORE_PATH: f.restore + "-missing" },
          { OPENCODE_CODEX_BINARY_PATH: undefined },
          { OPENCODE_CODEX_BINARY_PATH: f.profile },
          { OPENCODE_CODEX_PROFILE_PATH: undefined },
          { OPENCODE_CODEX_PROFILE_PATH: profileLink },
        ]) {
          expect(yield* withEnv(invalid, () => p.call())).toMatchObject(absent)
        }
        for (const [file, mode] of [
          [f.restore, 0o720],
          [f.binary, 0o702],
          [f.profile, 0o750],
        ] as const) {
          yield* Effect.promise(() => chmod(file, mode))
          expect(yield* p.call()).toMatchObject(absent)
          yield* Effect.promise(() => chmod(file, 0o700))
        }

        const start = (yield* p.wire).length
        expect(yield* p.call()).toMatchObject(catalog(false, true))
        expect(yield* p.open("unowned:other")).toMatchObject({ status: 409, body: { reason: "refused" } })
        const opened = yield* p.open(externalSessionID)
        expect(opened).toMatchObject({
          status: 200,
          body: { data: { adapterID, externalSessionID, readOnly: true, history: "unavailable" } },
        })
        yield* withEnv({ OPENCODE_CODEX_ACP_PATH: f.listing }, () =>
          Effect.gen(function* () {
            expect(yield* p.call()).toMatchObject(catalog(true, true))
            expect(yield* p.open(externalSessionID)).toEqual(opened)
            expect(yield* p.open("owned:both")).toMatchObject({ status: 200 })
          }),
        )
        expect(yield* withEnv(listingOnly, () => p.open(externalSessionID))).toMatchObject(refused)
        expect((yield* p.wire).slice(start)).toEqual(
          ["unowned:other", externalSessionID, "owned:both"].flatMap((sessionId) => [
            {
              role: "restore",
              shellCanary: "unset",
              canary: null,
              args: ["--codex-binary", f.binary, "--profile", f.profile],
            },
            {
              role: "restore",
              method: "initialize",
              params: { protocolVersion: 1, clientCapabilities: { _meta: { codexSessionReadScope: { version: 1 } } } },
            },
            { role: "restore", method: "_session/verifyReadScope", params: { sessionId, cwd: p.directory } },
          ]),
        )
      }),
    )
  }))

test("offers only the operator writer policy, refuses stale reviews, and never resends an attempted draft", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* withEnv({ ...f.env, OPENCODE_CODEX_ACP_PATH: f.listing }, () =>
      Effect.gen(function* () {
        const target = (externalSessionID: string, sessionID: string) => ({ adapterID, externalSessionID, sessionID })
        const unavailable = { status: 200, body: { canSend: false } }
        for (const flag of [
          "external_session_first_send",
          "codex_acp_first_send",
          "external_session_restore",
          "codex_acp_restore",
        ] as const) {
          const disabled = yield* f.project(flag, flag)
          const opened = yield* disabled.open("owned:disabled")
          if (flag.endsWith("restore")) expect(opened).toMatchObject({ status: 404 })
          else expect(opened).toMatchObject({ status: 200 })
          expect(
            yield* disabled.call(
              "/first-send-capability",
              target("owned:disabled", opened.body.data?.sessionID ?? "ses_unavailable"),
            ),
          ).toMatchObject(unavailable)
        }
        const p = yield* f.project("write")
        const draft = Effect.fnUntraced(function* (externalSessionID: string, text: string) {
          const opened = yield* p.open(externalSessionID)
          expect(opened.status).toBe(200)
          const destination = target(externalSessionID, opened.body.data.sessionID)
          return { destination, input: { ...destination, text } }
        })
        const ok = yield* draft("owned:success", "  Exact draft\n ")
        const lost = yield* draft("owned:lost", "Loss is not retries.")
        const capability = p.call("/first-send-capability", ok.destination)
        for (const invalid of [
          { OPENCODE_CODEX_WRITER_LAUNCHER_PATH: undefined },
          { OPENCODE_CODEX_WRITER_LAUNCHER_PATH: f.restore + "-missing" },
          { OPENCODE_CODEX_SCOPED_RESTORE_PATH: undefined },
        ])
          expect(yield* withEnv(invalid, () => capability)).toMatchObject(unavailable)
        const writerLink = f.writer + "-symlink"
        yield* Effect.promise(() => symlink(f.writer, writerLink))
        expect(yield* withEnv({ OPENCODE_CODEX_WRITER_LAUNCHER_PATH: writerLink }, () => capability)).toMatchObject(
          unavailable,
        )
        const savedConfig = f.config + ".saved"
        yield* Effect.promise(() => rename(f.config, savedConfig))
        expect(yield* capability).toMatchObject(unavailable)
        yield* Effect.promise(() => symlink(savedConfig, f.config))
        expect(yield* capability).toMatchObject(unavailable)
        yield* Effect.promise(async () => {
          await rename(savedConfig, f.config)
          await chmod(f.config, 0o640)
        })
        expect(yield* capability).toMatchObject(unavailable)
        yield* Effect.promise(() => chmod(f.config, 0o600))
        const beforeReview = yield* p.wire
        const initial = yield* capability
        expect(initial).toMatchObject({
          status: 200,
          body: { canSend: true, policy: { id: "codex-read-only-v1" } },
        })
        expect(initial.body.policy.revision).toMatch(/^[0-9a-f]{64}$/)
        expect(initial.body.policy.disclosure).toBe(
          "Codex runs tools under this server’s Codex policy (read-only sandbox, on-request approval with user reviewer, goals disabled). Some tools can run without asking here. If Codex requests approval, OpenCode cancels it.",
        )
        const review = Effect.fnUntraced(function* (input: typeof ok.input) {
          const reviewed = yield* p.call("/first-send-review", input)
          expect(reviewed.status).toBe(200)
          const {
            reviewID,
            policy: { id, revision },
          } = reviewed.body
          return { ...input, reviewID, policy: { id, revision } }
        })
        const confirm = (input: Effect.Success<ReturnType<typeof review>>) => p.call("/first-send-confirm", input)
        const stale = yield* review(ok.input)
        expect(stale.policy.revision).toBe(initial.body.policy.revision)
        yield* f.setConfig("[fixture]\nvalue = 2\n")
        expect((yield* capability).body.policy.revision).not.toBe(stale.policy.revision)
        expect(yield* confirm(stale)).toMatchObject({ status: 409, body: { reason: "policy-changed" } })
        expect(yield* p.wire).toEqual(beforeReview)

        // A stat change invalidates the executable cache; the transaction-safe check can't refill it.
        for (const file of [f.writer, f.binary]) {
          const revision = (yield* capability).body.policy.revision
          yield* Effect.promise(() => writeFile(file, "\n# change\n", { flag: "a" }))
          expect(codexBackend.firstSendPolicy?.(p.directory, { cachedOnly: true })).toBeUndefined()
          const refreshed = (yield* capability).body.policy.revision
          expect(refreshed).not.toBe(revision)
          expect(codexBackend.firstSendPolicy?.(p.directory, { cachedOnly: true })?.policy.revision).toBe(refreshed)
        }

        yield* p.mode("busy")
        const busy = yield* review(ok.input)
        expect(yield* confirm(busy)).toMatchObject({ status: 409, body: { reason: "busy" } })
        expect(yield* p.call("/first-send-status", ok.destination)).toMatchObject({ body: { status: "not-attempted" } })
        yield* p.mode("workspace-write")
        const wrongMode = yield* review(ok.input)
        expect(yield* confirm(wrongMode)).toMatchObject({ status: 409, body: { reason: "policy-unverified" } })
        yield* p.mode("read-only")
        const fresh = yield* review(ok.input)
        const results = yield* Effect.all([confirm(fresh), confirm(fresh)], { concurrency: "unbounded" })
        expect(results.map((result) => result.status).sort()).toEqual([200, 409])
        expect(results.find((result) => result.status === 200)?.body).toEqual({
          status: "acknowledged",
          stopReason: "end_turn",
        })
        expect(results.find((result) => result.status === 409)?.body).toMatchObject({ reason: "invalid-review" })
        const uncertain = yield* review(lost.input)
        expect(yield* confirm(uncertain)).toEqual({ status: 200, body: { status: "unknown" } })
        expect(yield* confirm(uncertain)).toMatchObject({ status: 409, body: { reason: "invalid-review" } })
        expect(yield* p.call("/first-send-status", lost.destination)).toMatchObject({ body: { status: "unknown" } })
        expect(yield* p.call("/first-send-review", lost.input)).toMatchObject({
          status: 409,
          body: { reason: "slot-unavailable" },
        })

        const sent = (yield* p.wire).slice(beforeReview.length)
        expect(sent.every((entry) => entry.role === "writer")).toBe(true)
        expect(sent.filter((entry) => entry.args)).toEqual(
          Array.from({ length: 4 }, () => ({
            role: "writer",
            shellCanary: "unset",
            canary: null,
            args: ["--codex-binary", f.binary, "--profile", f.profile, "--policy", "read-only"],
          })),
        )
        expect(sent.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params)).toEqual(
          [ok, lost].map(({ input }) => ({
            sessionId: input.externalSessionID,
            prompt: [{ type: "text", text: input.text }],
          })),
        )
        expect(sent.filter((entry) => entry.result)).toEqual([
          { role: "writer", result: { outcome: { outcome: "cancelled" } } },
        ])
      }),
    )
  }))

test("operator policy modes, explicit flag and ceiling, revisions, and both directions of filesystem overlap", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* withEnv(f.env, () =>
      Effect.gen(function* () {
        const p = yield* f.project("policy-matrix")
        const externalSessionID = "owned:matrix"
        const opened = yield* p.open(externalSessionID)
        expect(opened).toMatchObject({ status: 200, body: { data: { externalSessionID } } })
        const target = { adapterID, externalSessionID, sessionID: opened.body.data.sessionID }
        const capability = p.call("/send-capability", target)
        const readOnly = (yield* capability).body
        expect(readOnly.policy.id).toBe("codex-read-only-v1")
        expect(readOnly).not.toHaveProperty("approvalMode") // The project opted in, the operator didn't.
        expect(
          yield* p.call("/send-review", { ...target, text: "Draft", approvalMode: "reject-effect-v1" }),
        ).toMatchObject({
          status: 409,
          body: { reason: "invalid-review" },
        })
        const revisions = new Set<string>([readOnly.policy.revision])
        for (const [writer, env, id, interactive] of [
          ["read-only", "0", "codex-read-only-v1", false],
          ["read-only", "false", "codex-read-only-v1", false],
          ["read-only", "1", "codex-read-only-approvals-v2", true],
          ["workspace-write", "false", "codex-workspace-write-v1", false],
          ["workspace-write", "true", "codex-workspace-write-approvals-v2", true],
        ] as const) {
          const current = (yield* withEnv(
            { OPENCODE_CODEX_WRITER_POLICY: writer, OPENCODE_CODEX_INTERACTIVE_APPROVALS: env },
            () => capability,
          )).body
          expect(current.policy.id).toBe(id)
          expect(current.approvalMode).toBe(interactive ? "reject-effect-v1" : undefined)
          revisions.add(current.policy.revision)
        }
        expect(revisions.size).toBe(4)
        for (const value of ["", "agent", "read-only "]) {
          expect(yield* withEnv({ OPENCODE_CODEX_WRITER_POLICY: value }, () => capability)).toEqual({
            status: 200,
            body: { canSend: false },
          })
          expect(yield* withEnv({ OPENCODE_CODEX_INTERACTIVE_APPROVALS: value }, () => capability)).toEqual({
            status: 200,
            body: { canSend: false },
          })
        }
        const withoutFlag = yield* f.project("no-approval-flag", "external_session_approvals")
        const other = yield* withoutFlag.open(externalSessionID)
        expect(
          (yield* withEnv({ OPENCODE_CODEX_INTERACTIVE_APPROVALS: "1" }, () =>
            withoutFlag.call("/send-capability", { ...target, sessionID: other.body.data.sessionID }),
          )).body,
        ).not.toHaveProperty("approvalMode")

        const alias = path.join(f.root, "project-link")
        const inside = path.join(f.profile, "workspace")
        const nestedWriter = path.join(p.directory, "writer")
        yield* Effect.promise(async () => {
          await mkdir(inside)
          await symlink(p.directory, alias)
          await writeFile(nestedWriter, "#!/bin/sh\nexit 1\n", { mode: 0o700 })
        })
        for (const cwd of [f.root, f.profile, inside, f.writer, alias, path.relative(process.cwd(), p.directory)])
          expect(codexBackend.firstSendPolicy?.(cwd)).toBeUndefined()
        for (const key of ["OPENCODE_CODEX_WRITER_LAUNCHER_PATH", "OPENCODE_CODEX_BINARY_PATH"])
          expect(yield* withEnv({ [key]: nestedWriter }, () => capability)).toEqual({
            status: 200,
            body: { canSend: false },
          })
      }),
    )
  }))

test("only the initiating client can answer the exact live approval; stale decisions never reopen an attempt", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* withEnv(
      { ...f.env, OPENCODE_CODEX_WRITER_POLICY: "workspace-write", OPENCODE_CODEX_INTERACTIVE_APPROVALS: "true" },
      () =>
        Effect.gen(function* () {
          const p = yield* f.project("live-approvals")
          const first = f.connectClient()
          const second = f.connectClient()
          const db = Context.get(f.host.context, Database.Service).db
          const waitForPending = (access: Parameters<typeof first.sendApprovalPending>[0]) =>
            Effect.gen(function* () {
              while (true) {
                const result = yield* Effect.promise(() => first.sendApprovalPending(access))
                if (result.pending) return result.pending
                yield* Effect.sleep("10 millis")
              }
            }).pipe(Effect.timeout("3 seconds"))
          yield* p.mode("workspace-write")
          for (const scenario of [
            "allow-once",
            "deny",
            "cancel",
            "policy-changed",
            "expired",
            "receipt-not-written",
          ] as const) {
            const decision = scenario === "cancel" || scenario === "receipt-not-written" ? "deny" : scenario
            const noDecision = scenario === "policy-changed" || scenario === "expired"
            const uncertain = noDecision || scenario === "receipt-not-written"
            const externalSessionID = `owned:${scenario}`
            const opened = yield* p.open(externalSessionID)
            expect(opened).toMatchObject({ status: 200, body: { data: { externalSessionID } } })
            const target = { adapterID, externalSessionID, sessionID: opened.body.data.sessionID as string }
            const destination = { ...target, directory: p.directory }
            const text = "Synthetic client draft"
            expect(yield* p.call("/first-send-capability", target)).toEqual({ status: 200, body: { canSend: false } })
            expect(yield* Effect.promise(() => first.sendCapability(destination))).toMatchObject({
              canSend: true,
              nextTurn: 1,
              multiTurn: true,
              approvalMode: "reject-effect-v1",
            })
            expect(yield* p.call("/send-review", { ...target, text })).toMatchObject({
              status: 409,
              body: { reason: "invalid-review" },
            })
            for (const legacy of [
              { interactiveApprovals: true },
              { approvalMode: "unknown-mode-canary" },
              { approvalMode: "reject-effect-v1", interactiveApprovals: true },
            ]) {
              expect(yield* p.call("/send-review", { ...target, text, ...legacy })).toMatchObject({
                status: 400,
                body: { message: "Invalid external send payload." },
              })
            }
            const reviewed = yield* Effect.promise(() =>
              first.sendReview({ ...destination, text, approvalMode: "reject-effect-v1" }),
            )
            expect(reviewed.approvalToken).toMatch(/^[0-9a-f]{64}$/)
            const { attemptID, approvalToken, reviewID, turn } = reviewed
            const policy = { id: reviewed.policy.id, revision: reviewed.policy.revision }
            const access = { ...destination, attemptID }
            const wrong = { ...access, approvalToken: "f".repeat(64) }
            const valid = { ...access, approvalToken }
            expect(yield* Effect.promise(() => first.sendApprovalPending(valid))).toEqual({ pending: null })
            expect(
              yield* p.call("/send-confirm", { ...target, text, reviewID, turn, attemptID, policy }),
            ).toMatchObject({ status: 409, body: { reason: "invalid-review" } })
            const confirm = yield* Effect.promise(() =>
              first.sendConfirm({ ...valid, text, reviewID, turn, policy }),
            ).pipe(Effect.forkChild())
            const pending = yield* waitForPending(valid)
            expect(pending).toMatchObject({
              kind: "command",
              command: "  printf 'synthetic command'  ",
              cwd: p.directory,
              reason: "Synthetic reason",
              rejectEffect: scenario === "cancel" ? "cancel" : "decline",
              attemptID,
            })
            const reply = { requestID: pending.requestID, decision: "allow-once" as const }
            for (const denied of [access, wrong, { ...valid, externalSessionID: "owned:wrong" }]) {
              expect(yield* Effect.promise(() => second.sendApprovalPending(denied))).toEqual({ pending: null })
              expect(yield* Effect.promise(() => second.sendApprovalReply({ ...denied, ...reply }))).toEqual({
                applied: false,
              })
            }
            expect(
              yield* Effect.promise(() =>
                first.sendApprovalReply({ ...valid, ...reply, requestID: crypto.randomUUID() }),
              ),
            ).toEqual({ applied: false })
            expect(yield* Effect.promise(() => first.sendApprovalPending(valid))).toEqual({ pending })
            if (decision === "policy-changed") {
              yield* withEnv({ OPENCODE_CODEX_INTERACTIVE_APPROVALS: "false" }, () =>
                Effect.gen(function* () {
                  expect(yield* Effect.promise(() => first.sendApprovalReply({ ...valid, ...reply }))).toEqual({
                    applied: false,
                  })
                  expect(yield* Fiber.join(confirm)).toMatchObject({ status: "unknown", attemptID })
                }),
              )
            } else if (decision === "expired") {
              const clock = spyOn(Date, "now").mockReturnValue(pending.expiresAt)
              yield* Effect.promise(() => first.sendApprovalReply({ ...valid, ...reply })).pipe(
                Effect.tap((result) => Effect.sync(() => expect(result).toEqual({ applied: false }))),
                Effect.ensuring(Effect.sync(() => clock.mockRestore())),
              )
              expect(yield* Fiber.join(confirm)).toEqual({ status: "unknown", attemptID, turn: 1 })
            } else if (scenario === "receipt-not-written") {
              // The peer replies normally, but SQLite does not apply the acknowledgement CAS.
              yield* db.$client.unsafe(`CREATE TRIGGER ignore_send_ack BEFORE UPDATE ON kv
                WHEN OLD.key LIKE 'acp-first-send-target/v1/%' AND json_extract(NEW.value, '$.kind') = 'turn-acknowledged'
                BEGIN SELECT RAISE(IGNORE); END`)
              expect(yield* Effect.promise(() => first.sendApprovalReply({ ...valid, ...reply, decision }))).toEqual({
                applied: true,
              })
              expect(yield* Fiber.join(confirm)).toEqual({ status: "unknown", attemptID, turn: 1 })
              yield* db.$client.unsafe("DROP TRIGGER ignore_send_ack")
            } else {
              expect(yield* Effect.promise(() => first.sendApprovalReply({ ...valid, ...reply, decision }))).toEqual({
                applied: true,
              })
              expect(yield* Fiber.join(confirm)).toMatchObject({
                status: "acknowledged",
                stopReason: scenario === "cancel" ? "cancelled" : "end_turn",
                attemptID,
              })
            }
            expect(yield* Effect.promise(() => first.sendApprovalPending(valid))).toEqual({ pending: null })
            expect(yield* Effect.promise(() => first.sendApprovalReply({ ...valid, ...reply }))).toEqual({
              applied: false,
            })
            const wire = (yield* p.wire)
              .filter((entry) => entry.result)
              .slice(-3)
              .map((entry) => entry.result.outcome)
            expect(wire.slice(0, 2)).toEqual([{ outcome: "cancelled" }, { outcome: "cancelled" }])
            expect(wire[2]).toEqual(
              noDecision
                ? { outcome: "cancelled" }
                : {
                    outcome: "selected",
                    optionId: decision === "deny" ? "fixture-deny" : "fixture-allow",
                  },
            )
            const rows = yield* db.$client.unsafe<{ value: string }>(
              "SELECT value FROM kv WHERE key LIKE 'acp-first-send-target/v1/%'",
            )
            const persisted = JSON.stringify(rows)
            for (const secret of [approvalToken!, text, pending.command, pending.reason!, pending.cwd])
              expect(persisted).not.toContain(secret)
            expect(yield* Effect.promise(() => first.sendStatus(destination))).toMatchObject({
              status: uncertain ? "unknown" : "acknowledged",
              attemptID,
            })
            const next = yield* Effect.promise(() => first.sendCapability(destination))
            if (uncertain) {
              expect(next).toEqual({ canSend: false })
              expect(
                yield* p.call("/send-review", { ...target, text, approvalMode: "reject-effect-v1" }),
              ).toMatchObject({
                status: 409,
                body: { reason: "slot-unavailable" },
              })
            } else {
              expect(next).toMatchObject({
                canSend: true,
                nextTurn: 2,
                multiTurn: true,
                approvalMode: "reject-effect-v1",
              })
              if (scenario === "cancel") {
                expect(yield* Effect.promise(() => first.sendStatus(destination))).toMatchObject({
                  stopReason: "cancelled",
                })
                const freshText = "Fresh turn after cancellation"
                const fresh = yield* Effect.promise(() =>
                  first.sendReview({
                    ...destination,
                    text: freshText,
                    approvalMode: "reject-effect-v1",
                  }),
                )
                expect(fresh.turn).toBe(2)
                expect(fresh.attemptID).not.toBe(attemptID)
                const freshAccess = { ...destination, attemptID: fresh.attemptID, approvalToken: fresh.approvalToken }
                const freshConfirm = yield* Effect.promise(() =>
                  first.sendConfirm({
                    ...freshAccess,
                    text: freshText,
                    reviewID: fresh.reviewID,
                    turn: fresh.turn,
                    policy,
                  }),
                ).pipe(Effect.forkChild())
                const freshPending = yield* waitForPending(freshAccess)
                expect(yield* Effect.promise(() => first.sendApprovalReply({ ...freshAccess, ...reply }))).toEqual({
                  applied: false,
                })
                expect(
                  yield* Effect.promise(() =>
                    first.sendApprovalReply({
                      ...freshAccess,
                      requestID: freshPending.requestID,
                      decision: "allow-once",
                    }),
                  ),
                ).toEqual({ applied: true })
                expect(yield* Fiber.join(freshConfirm)).toMatchObject({
                  status: "acknowledged",
                  stopReason: "end_turn",
                  turn: 2,
                  attemptID: fresh.attemptID,
                })
              }
            }
          }
          expect((yield* p.wire).filter((entry) => entry.role === "writer" && entry.args)).toEqual(
            Array.from({ length: 7 }, () => ({
              role: "writer",
              shellCanary: "unset",
              canary: null,
              args: [
                "--codex-binary",
                f.binary,
                "--profile",
                f.profile,
                "--policy",
                "workspace-write",
                "--interactive-approvals-v2",
              ],
            })),
          )
        }),
    )
  }))

test("an older ACP peer's unqualified approval is cancelled without a pending request", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* withEnv({ ...f.env, OPENCODE_CODEX_INTERACTIVE_APPROVALS: "true" }, () =>
      Effect.gen(function* () {
        const p = yield* f.project("missing-effect")
        yield* p.mode("read-only")
        const externalSessionID = "owned:missing-effect"
        const opened = yield* p.open(externalSessionID)
        const target = { directory: p.directory, adapterID, externalSessionID, sessionID: opened.body.data.sessionID }
        const client = f.connectClient()
        const text = "Unqualified peer fixture"
        const { reviewID, attemptID, turn, policy, approvalToken } = yield* Effect.promise(() =>
          client.sendReview({ ...target, text, approvalMode: "reject-effect-v1" }),
        )
        const access = { ...target, attemptID, approvalToken }
        const confirm = yield* Effect.promise(() =>
          client.sendConfirm({ ...access, text, reviewID, turn, policy: { id: policy.id, revision: policy.revision } }),
        ).pipe(Effect.forkChild())
        expect(yield* Effect.promise(() => client.sendApprovalPending(access))).toEqual({ pending: null })
        expect(yield* Fiber.join(confirm).pipe(Effect.timeout("3 seconds"))).toMatchObject({ status: "acknowledged" })
        expect(yield* Effect.promise(() => client.sendApprovalPending(access))).toEqual({ pending: null })
        expect((yield* p.wire).filter((entry) => entry.result).map((entry) => entry.result.outcome)).toEqual([
          { outcome: "cancelled" }, // Setup callbacks are never shown.
          { outcome: "cancelled" }, // A labeled reject option is not effect evidence.
        ])
      }),
    )
  }))
