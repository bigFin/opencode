import { Schema } from "effect"
import type { Client, InitializeResponse } from "@agentclientprotocol/sdk"
import { accessSync, constants, statSync } from "node:fs"
import path from "node:path"
import { connect } from "#acp-connection"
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

const id = Provider.ID.make("codex-acp")
const qualifiedAdapter = (info: InitializeResponse["agentInfo"]) =>
  info?.name === "@agentclientprotocol/codex-acp" && info.version === "2.13.0"

export const codexBackend: AcpBackend.ExistingDescriptor & { readonly restoreOnly: true } = {
  id,
  name: "Codex ACP",
  providerID: id,
  restoreOnly: true,
  flag: "codex_acp_restore",
  // Text-only transport and denied ACP permission requests do not establish
  // the restored Codex profile's own automatic tool execution policy.
  firstSendFlag: "codex_acp_first_send",
  existingAvailable: () => launcher() !== undefined,
  listing(cwd) {
    if (cwd.trim() !== cwd) return // The pinned adapter trims its cwd filter.
    const executable = launcher()
    if (!executable) return
    return {
      command: [executable],
      qualified: ({ agentInfo }) => qualifiedAdapter(agentInfo),
      ignoredNotifications: ["_auth/status_update", "auth/status_update"],
    }
  },
  // Resume may start a saved active goal before any prompt. No new wrappers
  // can be opened until native passive reading AND scope membership qualify.
}

// Writer-only transport. It is not registered for read-only open or send.
export async function connectExistingCodexWriter(cwd: string, client: Client, signal: AbortSignal, sessionId: string) {
  if (!sessionId.trim() || !sessionId.isWellFormed())
    throw new RestoreRejection("refused", "Expected an exact Codex session ID")
  const executable = launcher()
  if (!executable) throw new RestoreRejection("unsupported", "No configured Codex ACP launcher")
  return connect([executable], cwd, client, signal, {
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
  })
}
