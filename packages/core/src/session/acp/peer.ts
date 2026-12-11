import type { Client } from "@agentclientprotocol/sdk"
import type { AcpBackend, Peer } from "./backend.js"
import { RestoreRejection } from "./restore-rejection.js"

export const SETUP_MS = 60_000

// This is a destination chosen explicitly, not evidence that any prompt completed.
export type ExistingBinding = {
  readonly backendID: string
  readonly cwd: string
  readonly sessionId: string
}

export type ExistingVerifier = Pick<AcpBackend.ExistingDescriptor, "id" | "verifyRead" | "connectExisting">

export async function verifyExistingBinding(
  backend: ExistingVerifier,
  binding: ExistingBinding,
  modelID: string | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (binding.backendID !== backend.id || !binding.sessionId.trim() || !binding.sessionId.isWellFormed())
    throw new RestoreRejection("refused", "Invalid exact ACP binding")
  const verifyRead = backend.verifyRead
  if (verifyRead) {
    if (modelID !== undefined) throw new RestoreRejection("unsupported", "A read cannot select a model")
    await verifyRead.call(backend, binding.cwd, signal, binding.sessionId)
    signal.throwIfAborted()
    return
  }
  // Older openers (including Antigravity) retain their existing behavior.
  // An unqualified adapter must not provide this connector as a read fallback.
  if (!backend.connectExisting) throw new RestoreRejection("unsupported", "No qualified external-session opener")
  return verifyExistingPeer(backend, binding, modelID, signal)
}

export async function openExistingPeer(
  backend: Pick<AcpBackend.Descriptor, "id" | "connectExisting">,
  binding: ExistingBinding,
  client: Client,
  modelID: string | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (!binding.sessionId.trim() || binding.backendID !== backend.id) throw new Error("Invalid ACP session binding")
  if (!backend.connectExisting) throw new Error("ACP backend does not support opening existing sessions")
  const peer = await backend.connectExisting(
    binding.cwd,
    {
      requestPermission: (request) => client.requestPermission(request),
      sessionUpdate: (event) => client.sessionUpdate(event),
    },
    AbortSignal.any([signal, AbortSignal.timeout(SETUP_MS)]),
    binding.sessionId,
  )
  try {
    if (peer.sessionId !== binding.sessionId) throw new Error("ACP agent returned a different session ID")
    await selectModel(peer, modelID, signal)
    signal.throwIfAborted()
    return peer
  } catch (cause) {
    await peer.close().catch(() => {})
    throw cause
  }
}

export async function verifyExistingPeer(
  backend: Pick<AcpBackend.Descriptor, "id" | "connectExisting">,
  binding: ExistingBinding,
  modelID: string | undefined,
  signal: AbortSignal,
) {
  const peer = await openExistingPeer(
    backend,
    binding,
    { requestPermission: async () => ({ outcome: { outcome: "cancelled" } }), sessionUpdate: () => {} },
    modelID,
    signal,
  )
  await peer.close()
  signal.throwIfAborted()
}

export async function promptExistingOnce(peer: Peer, ...args: Parameters<Peer["prompt"]>) {
  try {
    return await peer.prompt(...args)
  } catch (cause) {
    // A failed write or lost reply does not prove that the agent did not get the request.
    throw new Error("The harness may have received this message. It wasn’t resent.", { cause })
  }
}

type Resume = { sessionId: string; legacy: boolean }

export async function prepareOrdinaryPeer<T extends { peer: Peer }>(options: {
  owner?: T
  saved?: { value: Resume; offset: number }
  open: (resume?: Resume) => Promise<T>
  remove: (owner: T) => Promise<void>
  modelID?: string
  signal: AbortSignal
}) {
  const { saved, open, remove, modelID, signal } = options
  let offset = saved?.offset ?? 0
  const restore = async () => {
    try {
      return await open(saved?.value)
    } catch {
      signal.throwIfAborted()
      // Only OpenCode-created sessions may rebuild from the local transcript.
      offset = 0
      return open()
    }
  }
  let owner = options.owner ?? (saved ? await restore() : await open())
  try {
    await selectModel(owner.peer, modelID, signal)
  } catch (error) {
    if (!offset || !invalidSession(error) || signal.aborted) throw error
    await remove(owner)
    owner = await restore()
    try {
      await selectModel(owner.peer, modelID, signal)
    } catch (again) {
      if (!offset || !invalidSession(again) || signal.aborted) throw again
      await remove(owner)
      owner = await open()
      offset = 0
      await selectModel(owner.peer, modelID, signal)
    }
  }
  return { owner, offset }
}

const invalidSession = (error: unknown) =>
  error instanceof Error &&
  /session.*(?:not found|expired|invalid|unknown|closed|does not exist)|(?:unknown|invalid|no such) session|acp agent exited|connection closed/i.test(
    error.message,
  )

async function selectModel(peer: Peer, modelID: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  if (modelID === undefined) return
  if (!peer.select) throw new Error("ACP agent does not provide model selection")
  const limit = AbortSignal.any([signal, AbortSignal.timeout(SETUP_MS)])
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      new Promise<never>((_, reject) => {
        onAbort = () => {
          if (signal.aborted) {
            void peer.close().catch(() => {})
            reject(signal.reason)
            return
          }
          reject(new Error(`Timed out selecting ACP model ${modelID}`))
        }
        limit.addEventListener("abort", onAbort, { once: true })
      }),
      peer.select(modelID),
    ])
  } finally {
    if (onAbort) limit.removeEventListener("abort", onAbort)
  }
}
