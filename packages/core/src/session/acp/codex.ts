import { Schema } from "effect"
import type { Client, InitializeResponse } from "@agentclientprotocol/sdk"
import { createHash } from "node:crypto"
import { accessSync, constants, readFileSync, realpathSync, statSync, type Stats } from "node:fs"
import path from "node:path"
import { connect } from "#acp-connection"
import { REJECT_EFFECT_APPROVAL_MODE } from "@opencode/schema/harness-policy"
import { Provider } from "@opencode/schema/provider"
import type { AcpBackend } from "./backend.js"
import { RestoreRejection } from "./restore-rejection.js"

const ActiveWriter = Schema.Struct({
  reason: Schema.Literal("thread_active_writer"),
  threadId: Schema.String,
})
const decodeActiveWriter = Schema.decodeUnknownOption(ActiveWriter)

// A host operator supplies an executable launcher, not a package name, shell
// string, provider setting, or PATH search. Catalog reads never execute it.
function launcher() {
  const executable = process.env.OPENCODE_CODEX_ACP_PATH
  if (!executable || !path.isAbsolute(executable)) return
  try {
    if (!statSync(executable).isFile()) return
    accessSync(executable, constants.X_OK)
    return executable
  } catch {
    return
  }
}

function operatorExecutable(executable: string | undefined) {
  if (!executable || realpathSync(executable) !== executable) return
  const stat = statSync(executable)
  if (!stat.isFile() || (stat.mode & 0o022) !== 0) return
  accessSync(executable, constants.X_OK)
  return { path: executable, stat }
}

function privateProfile(profile: string | undefined, exactMode = false) {
  if (!profile || realpathSync(profile) !== profile) return
  const stat = statSync(profile)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return
  if (exactMode ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o077) === 0) return profile
}

function scopedList() {
  try {
    const launcher = operatorExecutable(process.env.OPENCODE_CODEX_SCOPED_LIST_PATH)
    const binary = operatorExecutable(process.env.OPENCODE_CODEX_BINARY_PATH)
    const profile = privateProfile(process.env.OPENCODE_CODEX_PROFILE_PATH, true)
    if (launcher && binary && profile) return { launcher, binary, profile }
  } catch {
    return
  }
}

function scopedRestore() {
  try {
    const launcher = operatorExecutable(process.env.OPENCODE_CODEX_SCOPED_RESTORE_PATH)
    if (!launcher) return
    const binary = operatorExecutable(process.env.OPENCODE_CODEX_BINARY_PATH)
    const profile = privateProfile(process.env.OPENCODE_CODEX_PROFILE_PATH)
    if (binary && profile) return { launcher, binary, profile }
  } catch {
    return
  }
}

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")
const executableHashes = new Map<string, { key: string; digest: string }>()
function executableHash(executable: { path: string; stat: Stats }, cachedOnly?: true) {
  const { dev, ino, size, mtimeMs } = executable.stat
  const key = JSON.stringify([dev, ino, size, mtimeMs])
  const cached = executableHashes.get(executable.path)
  if (cached?.key === key) return cached.digest
  // A file change under the dispatch guard must not rehash large executables
  // while the first-send transaction is holding SQLite's writer lock.
  if (cachedOnly) return
  const digest = sha256(readFileSync(executable.path))
  executableHashes.set(executable.path, { key, digest })
  return digest
}

const id = Provider.ID.make("codex-acp")
const disclosures = {
  "codex-read-only-v1":
    "Codex runs tools under this server’s Codex policy (read-only sandbox, on-request approval with user reviewer, goals disabled). Some tools can run without asking here. If Codex requests approval, OpenCode cancels it.",
  "codex-read-only-approvals-v2":
    "Codex runs tools under this server’s Codex policy (read-only sandbox, sandboxed shell network is off, on-request approval with user reviewer, goals disabled). Some read-only tools run without asking. Qualified command escalations ask Allow once or Deny (denying may stop the turn depending on Codex); this approval grants no future permission, unqualified approvals are refused, and denying does not undo prior work.",
  "codex-workspace-write-v1":
    "Codex runs tools under this server’s Codex policy (workspace-write sandbox with temp dirs excluded, sandboxed shell network is off, on-request approval with user reviewer, goals disabled). Workspace edits and permitted tools can run without asking here. If Codex requests approval, OpenCode cancels it.",
  "codex-workspace-write-approvals-v2":
    "Codex runs tools under this server’s Codex policy (workspace-write sandbox with temp dirs excluded, sandboxed shell network is off, on-request approval with user reviewer, goals disabled). Workspace edits run without asking; qualified command escalations ask Allow once or Deny (denying may stop the turn depending on Codex); this approval grants no future permission, unqualified approvals are refused, and denying does not undo prior work.",
} as const

export function codexOperatorApprovals() {
  switch (process.env.OPENCODE_CODEX_INTERACTIVE_APPROVALS) {
    case undefined:
    case "0":
    case "false":
      return false
    case "1":
    case "true":
      return true
  }
}

function contains(parent: string, child: string) {
  const relative = path.relative(parent, child)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

const qualifiedAdapter = (info: InitializeResponse["agentInfo"]) =>
  info?.name === "@agentclientprotocol/codex-acp" && info.version === "2.13.0"

export const codexBackend: AcpBackend.ExistingDescriptor & { readonly restoreOnly: true } = {
  id,
  name: "Codex ACP",
  providerID: id,
  restoreOnly: true,
  flag: "codex_acp_restore",
  firstSendFlag: "codex_acp_first_send",
  existingAvailable: () =>
    (process.env.OPENCODE_CODEX_SCOPED_LIST_PATH === undefined ? launcher() : scopedList()) !== undefined ||
    scopedRestore() !== undefined,
  listing(cwd) {
    if (cwd.trim() !== cwd) return // The pinned adapter trims its cwd filter.
    if (process.env.OPENCODE_CODEX_SCOPED_LIST_PATH !== undefined) {
      const list = scopedList()
      if (!list) return
      return {
        command: [list.launcher.path, "--codex-binary", list.binary.path, "--profile", list.profile],
        env: {},
        qualified: ({ agentInfo }) => qualifiedAdapter(agentInfo),
      }
    }
    const executable = launcher()
    if (!executable) return
    return {
      command: [executable],
      qualified: ({ agentInfo }) => qualifiedAdapter(agentInfo),
      ignoredNotifications: ["_auth/status_update", "auth/status_update"],
    }
  },
  get verifyRead(): AcpBackend.ExistingDescriptor["verifyRead"] {
    const restore = scopedRestore()
    if (!restore) return
    const command = [
      restore.launcher.path,
      "--codex-binary",
      restore.binary.path,
      "--profile",
      restore.profile,
    ] as const
    return async (cwd, signal, sessionId) => {
      const { verifyReadScope } = await import("./verify-read-scope.js")
      await verifyReadScope(command, cwd, sessionId, signal, undefined, {})
    }
  },
  firstSendPolicy(cwd, options) {
    const policyName = process.env.OPENCODE_CODEX_WRITER_POLICY ?? "read-only"
    if (policyName !== "read-only" && policyName !== "workspace-write") return
    const ceiling = codexOperatorApprovals()
    if (ceiling === undefined) return
    const approvalMode = ceiling && options?.interactiveApprovals === true ? REJECT_EFFECT_APPROVAL_MODE : undefined
    const policyID = `codex-${policyName}${approvalMode ? "-approvals-v2" : "-v1"}` as const
    const restore = scopedRestore()
    if (!restore) return
    try {
      const writer = operatorExecutable(process.env.OPENCODE_CODEX_WRITER_LAUNCHER_PATH)
      if (!writer) return
      if (!path.isAbsolute(cwd) || realpathSync(cwd) !== cwd || !statSync(cwd).isDirectory()) return
      if (
        [restore.profile, writer.path, restore.binary.path].some(
          (entry) => contains(cwd, entry) || contains(entry, cwd),
        )
      )
        return
      const config = path.join(restore.profile, "codex", "config.toml")
      if (realpathSync(config) !== config) return
      const stat = statSync(config)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) return
      const writerHash = executableHash(writer, options?.cachedOnly)
      const binaryHash = executableHash(restore.binary, options?.cachedOnly)
      if (!writerHash || !binaryHash) return
      const revision = sha256(
        JSON.stringify([
          policyID,
          policyName,
          approvalMode ?? false,
          writer.path,
          writerHash,
          restore.binary.path,
          binaryHash,
          restore.profile,
          sha256(readFileSync(config)),
        ]),
      )
      const command = [
        writer.path,
        "--codex-binary",
        restore.binary.path,
        "--profile",
        restore.profile,
        "--policy",
        policyName,
        ...(approvalMode ? ["--interactive-approvals-v2"] : []),
      ] as const
      return {
        policy: { id: policyID, disclosure: disclosures[policyID], revision },
        ...(approvalMode && { approvalMode }),
        connectExisting: (cwd, client, signal, sessionId) =>
          connectExistingCodexWriter(command, cwd, client, signal, sessionId, {}),
        verify: (evidence) => evidence.mode === policyName,
      }
    } catch {
      return
    }
  },
}

// Writer-only transport. The caller supplies the qualified command and its environment.
export async function connectExistingCodexWriter(
  command: readonly [string, ...string[]],
  cwd: string,
  client: Client,
  signal: AbortSignal,
  sessionId: string,
  env: NodeJS.ProcessEnv,
) {
  if (!sessionId.trim() || !sessionId.isWellFormed())
    throw new RestoreRejection("refused", "Expected an exact Codex session ID")
  return connect(
    command,
    cwd,
    client,
    signal,
    {
      sessionId,
      exact: true,
      resumeOnly: true,
      qualify: ({ agentInfo, agentCapabilities }) => {
        if (!qualifiedAdapter(agentInfo) || !agentCapabilities?.sessionCapabilities?.resume)
          throw new RestoreRejection("unsupported", "Codex ACP requires qualified exact resume support")
      },
      resumeRejection: (cause) => {
        if (!(cause instanceof Error) || !("code" in cause) || cause.code !== -32600 || !("data" in cause)) return
        const writer = decodeActiveWriter(cause.data)
        if (writer._tag === "Some" && writer.value.threadId === sessionId)
          return new RestoreRejection("busy", "The original Codex thread writer is still active")
      },
    },
    env,
  )
}
