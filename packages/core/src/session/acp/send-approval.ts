import type { Client } from "@agentclientprotocol/sdk"
import { validApprovalText } from "@opencode/schema/external-approval"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import path from "node:path"

export const approvalDigest = (token: string) => createHash("sha256").update(token).digest()

export function matchesApprovalToken(token: string | undefined, expected: Buffer) {
  return token?.length === 64 && /^[0-9a-f]{64}$/.test(token) && timingSafeEqual(approvalDigest(token), expected)
}

type Request = Parameters<Client["requestPermission"]>[0]
type Response = Awaited<ReturnType<Client["requestPermission"]>>
export type Decision = "allow-once" | "deny"
export const cancelled = (): Response => ({ outcome: { outcome: "cancelled" } })

function commandRequest(request: Request, sessionID: string) {
  const raw: unknown = request?.toolCall?.rawInput
  if (request?.sessionId !== sessionID || !raw || typeof raw !== "object") return
  const prototype = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null) return
  const input = raw as Record<string, unknown>
  const rejectEffect = input.rejectEffect
  if (
    input.kind !== "command" ||
    (rejectEffect !== "decline" && rejectEffect !== "cancel") ||
    !validApprovalText(input.command, 4096, true) ||
    !validApprovalText(input.cwd, 4096, true) ||
    !path.isAbsolute(input.cwd) ||
    (input.reason !== undefined && !validApprovalText(input.reason, 512)) ||
    !Array.isArray(request.options)
  )
    return
  const ids = new Set<string>()
  for (const option of request.options) {
    if (typeof option?.optionId !== "string" || !option.optionId.trim() || ids.has(option.optionId)) return
    ids.add(option.optionId)
  }
  const allow = request.options.filter((option) => option.kind === "allow_once")
  const deny = request.options.filter((option) => option.kind === "reject_once")
  if (allow.length !== 1 || deny.length !== 1) return
  return {
    details: {
      kind: "command" as const,
      rejectEffect: rejectEffect as "decline" | "cancel",
      command: input.command,
      cwd: input.cwd,
      ...(typeof input.reason === "string" && { reason: input.reason }),
    },
    allowOptionID: allow[0]!.optionId,
    rejectOptionID: deny[0]!.optionId,
  }
}

/** One in-memory pending request, owned by one dispatched prompt. */
export function sendApproval(options: {
  sessionID: string
  attemptID: string
  deadline: () => number
  policyCurrent: () => boolean
  onClose?: () => void
}) {
  let phase: "setup" | "open" | "closed" = "setup"
  let uncertain = false
  let pending:
    | {
        details: NonNullable<ReturnType<typeof commandRequest>>["details"] & {
          requestID: string
          attemptID: string
          expiresAt: number
        }
        finish: (decision?: Decision) => void
      }
    | undefined
  const close = () => {
    if (phase === "closed") return
    phase = "closed"
    pending?.finish()
    options.onClose?.()
  }
  const checkPolicy = () => {
    if (options.policyCurrent()) return true
    uncertain = true
    close()
    return false
  }
  const live = () => {
    if (phase !== "open" || !pending) return
    if (Date.now() >= pending.details.expiresAt) {
      uncertain = true
      close()
      return
    }
    if (checkPolicy()) return pending
  }
  const requestPermission: Client["requestPermission"] = async (request) => {
    if (phase !== "open" || pending || !checkPolicy()) return cancelled()
    const command = commandRequest(request, options.sessionID)
    if (!command) return cancelled()
    const now = Date.now()
    const budget = Math.min(45_000, options.deadline() - now - 5_000)
    if (budget < 1_000) return cancelled()
    const result = Promise.withResolvers<Response>()
    const timer = setTimeout(() => {
      uncertain = true
      close()
    }, budget)
    timer.unref()
    pending = {
      details: { ...command.details, requestID: randomUUID(), attemptID: options.attemptID, expiresAt: now + budget },
      finish(decision) {
        pending = undefined
        clearTimeout(timer)
        result.resolve(
          decision
            ? {
                outcome: {
                  outcome: "selected",
                  optionId: decision === "allow-once" ? command.allowOptionID : command.rejectOptionID,
                },
              }
            : cancelled(),
        )
      },
    }
    return result.promise
  }
  return {
    requestPermission,
    written() {
      if (phase !== "setup") return false
      phase = "open"
      return true
    },
    close,
    uncertain: () => uncertain,
    pending: () => live()?.details ?? null,
    reply(requestID: string, decision: Decision) {
      if (pending?.details.requestID !== requestID) return false
      const entry = live()
      if (!entry) return false
      entry.finish(decision)
      return true
    },
  }
}
