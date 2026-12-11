import type { Client, InitializeResponse } from "@agentclientprotocol/sdk"
import { execFile, spawn } from "node:child_process"
import { Writable } from "node:stream"
import { isPolicyUpdate, resumeMode, resumePolicy } from "./policy-evidence.js"
import { RestoreRejection } from "./restore-rejection.js"

export type Connect = typeof connect
export type ListAcpSessions = typeof listAcpSessions

type Resume = { sessionId: string; legacy?: boolean } & (
  | { exact?: undefined }
  | {
      exact: true
      resumeOnly?: true
      qualify?: (response: InitializeResponse) => void
      requireEcho?: true
      resumeRejection?: (cause: unknown) => RestoreRejection | undefined
    }
)

const CLOSE_TIMEOUT_MS = 2_000

export function launchAcpProcess(
  command: readonly [string, ...string[]],
  cwd: string,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
) {
  signal.throwIfAborted()
  const child = spawn(command[0], command.slice(1), {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
    detached: process.platform !== "win32",
    windowsHide: true,
    ...(env !== undefined ? { env } : {}),
  })
  const exited = Promise.withResolvers<never>()
  const reaped = new Promise<void>((resolve) => child.once("close", () => resolve()))
  child.once("error", (cause) => exited.reject(new Error(`Cannot start ACP agent: ${cause.message}`)))
  child.once("exit", (code, signal) => exited.reject(new Error(`ACP agent exited (${code ?? signal})`)))
  // The child can exit while no request is outstanding.
  void exited.promise.catch(() => {})
  const stop = () => {
    child.stdin.destroy()
    child.stdout.destroy()
    if (!child.pid) return
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode !== null) return
      execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      })
      return
    }
    // The detached group can still contain descendants after its leader exits.
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
    }
  }
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      stop()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          reaped,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              if (process.platform === "win32" && child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL")
              }
              resolve()
            }, CLOSE_TIMEOUT_MS)
            timer.unref()
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    })())
  const rpc = <T>(request: Promise<T>) => Promise.race([exited.promise, request])
  signal.addEventListener("abort", stop, { once: true })
  return { child, rpc, close, reaped, detach: () => signal.removeEventListener("abort", stop) }
}

async function start(
  command: readonly [string, ...string[]],
  cwd: string,
  signal: AbortSignal,
  maxMessageBytes: number,
  env?: NodeJS.ProcessEnv,
) {
  const { ClientSideConnection, ndJsonStream } = await import("@agentclientprotocol/sdk")
  const { child, rpc, close, reaped, detach } = launchAcpProcess(command, cwd, signal, env)
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout.on("data", (chunk: Buffer) => controller.enqueue(chunk))
      child.stdout.once("end", () => controller.close())
      child.stdout.once("error", (error) => controller.error(error))
    },
    cancel() {
      child.stdout.removeAllListeners("data")
      child.stdout.removeAllListeners("end")
      child.stdout.removeAllListeners("error")
      child.stdout.destroy()
    },
  })
  const stream = ndJsonStream(Writable.toWeb(child.stdin), stdout, {
    maxMessageBytes,
  })
  return { stream, ClientSideConnection, rpc, close, reaped, detach }
}

export type ListCommand = {
  readonly command: readonly [string, ...string[]]
  readonly env?: NodeJS.ProcessEnv
  readonly qualified: (response: InitializeResponse) => boolean
  readonly ignoredNotifications?: readonly string[]
}

// This path cannot open a session: it exposes no general ACP peer and only
// sends initialize and one list request. Known passive notifications are
// discarded; a request never reaches the ACP client's callback handlers.
export async function listAcpSessions(
  listing: ListCommand,
  cwd: string,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  const { stream, ClientSideConnection, rpc, close, detach } = await start(
    listing.command,
    cwd,
    signal,
    256 * 1024,
    listing.env,
  )
  try {
    const ignored = new Set(listing.ignoredNotifications)
    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async () => {
          throw new Error("Unexpected ACP list update")
        },
        requestPermission: async () => {
          throw new Error("Unexpected ACP list permission request")
        },
      }),
      {
        ...stream,
        readable: stream.readable.pipeThrough(
          new TransformStream({
            transform(message, controller) {
              if ("method" in message) {
                if (!("id" in message) && ignored.delete(message.method)) return
                throw new Error("Unexpected ACP callback during list")
              }
              controller.enqueue(message)
            },
          }),
        ),
      },
    )
    const request = <T>(pending: Promise<T>) =>
      rpc(
        Promise.race([
          pending,
          connection.closed.then(() => {
            throw new Error("ACP list connection closed")
          }),
        ]),
      )
    const initialized = await request(connection.initialize({ protocolVersion: 1, clientCapabilities: {} }))
    if (
      initialized.protocolVersion !== 1 ||
      !initialized.agentCapabilities?.sessionCapabilities?.list ||
      !listing.qualified(initialized)
    )
      throw new RestoreRejection("unsupported", "ACP agent does not qualify for listing")
    signal.throwIfAborted()
    return await request(connection.listSessions({ cwd, cursor }))
  } finally {
    await close()
    detach()
  }
}

export async function connect(
  command: readonly [string, ...string[]],
  cwd: string,
  client: Client,
  signal: AbortSignal,
  resume?: Resume,
  env?: NodeJS.ProcessEnv,
) {
  const { stream, ClientSideConnection, rpc, close, reaped, detach } = await start(
    command,
    cwd,
    signal,
    16 * 1024 * 1024,
    env,
  )
  let promptWritten: (() => void) | undefined
  let policyChanged = false
  let dispatchAllowed: (() => boolean) | undefined
  // The prompt frame's write is what tells a turn that setup notifications can no longer be told
  // apart from its own, so this marker must not depend on the opt-in trace.
  const connection = new ClientSideConnection(() => client, {
    ...stream,
    readable:
      resume?.exact && resume.resumeOnly
        ? stream.readable.pipeThrough(
            new TransformStream({
              transform(message, controller) {
                if (isPolicyUpdate(message)) policyChanged = true
                controller.enqueue(message)
              },
            }),
          )
        : stream.readable,
    writable: new WritableStream({
      async write(message) {
        const prompt = message && "method" in message && message.method === "session/prompt"
        if (prompt && dispatchAllowed && (policyChanged || !dispatchAllowed()))
          throw new Error("ACP peer's first-send policy is no longer verified")
        const written = prompt ? promptWritten : undefined
        const writer = stream.writable.getWriter()
        try {
          await writer.write(message)
        } finally {
          writer.releaseLock()
        }
        written?.()
      },
    }),
  })
  try {
    const initialized = await rpc(connection.initialize({ protocolVersion: 1, clientCapabilities: {} }))
    if (initialized.protocolVersion !== 1) throw new Error("ACP agent does not support ACP protocol version 1")
    if (resume?.exact) resume.qualify?.(initialized)
    const restoreSession = async (target: NonNullable<typeof resume>) => {
      const params = { cwd, sessionId: target.sessionId, mcpServers: [] }
      if (target.exact && target.resumeOnly && !initialized.agentCapabilities?.sessionCapabilities?.resume)
        throw new RestoreRejection("unsupported", "ACP policy setup requires exact resume")
      const restored = await rpc(
        initialized.agentCapabilities?.sessionCapabilities?.resume
          ? connection.resumeSession(params).catch((cause) => {
              throw (target.exact && target.resumeRejection?.(cause)) || cause
            })
          : initialized.agentCapabilities?.loadSession
            ? connection.loadSession(params)
            : Promise.reject(
                new RestoreRejection(
                  "unsupported",
                  "ACP session cannot be restored: agent does not support resume or load",
                ),
              ),
      )
      // ACP resume/load normally omits the ID. Some qualified adapters promise
      // an echo, and any echo that is present must match without normalization.
      if (target.exact) {
        if (restored && "sessionId" in restored) {
          if (restored.sessionId !== target.sessionId)
            throw new RestoreRejection("refused", "ACP agent returned a different session ID")
        } else if (target.requireEcho) {
          throw new RestoreRejection("refused", "ACP agent did not confirm the exact session ID")
        }
      }
      return { ...restored, sessionId: target.sessionId }
    }
    const session = resume ? await restoreSession(resume) : await rpc(connection.newSession({ cwd, mcpServers: [] }))
    signal.throwIfAborted()
    const sessionId = session.sessionId
    const peer = {
      close,
      closed: Promise.race([connection.closed, reaped]),
      session,
      image: initialized.agentCapabilities?.promptCapabilities?.image === true,
      prompt: (prompt: Parameters<typeof connection.prompt>[0]["prompt"], written?: () => void) => {
        promptWritten = written
        return rpc(connection.prompt({ sessionId, prompt }))
      },
      cancel: () => rpc(connection.cancel({ sessionId })),
      setConfig: (configId: string, value: string) =>
        rpc(connection.setSessionConfigOption({ sessionId, configId, value })),
      extension: (method: string, params: Record<string, unknown>) =>
        rpc(connection.extMethod(method, { ...params, sessionId })),
      sessionId,
    }
    if (resume?.exact && resume.resumeOnly) {
      const evidence = resumeMode(session)
      const invalidate = () => {
        policyChanged = true
      }
      void peer.closed.then(invalidate, invalidate)
      resumePolicy.set(peer, {
        evidence: () => (policyChanged ? undefined : evidence),
        arm: (allowed) => {
          dispatchAllowed = allowed
        },
      })
    }
    return peer
  } catch (cause) {
    await close()
    if (signal.aborted) {
      if (signal.reason instanceof Error && signal.reason.name === "TimeoutError")
        throw new Error("ACP setup timed out", { cause: signal.reason })
      throw signal.reason
    }
    if (resume?.exact && cause instanceof RestoreRejection) throw cause
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`ACP setup failed: ${detail}`, { cause })
  } finally {
    detach()
  }
}
