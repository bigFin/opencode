import { expect, jest, test } from "bun:test"
import { approvalDigest, cancelled, matchesApprovalToken, sendApproval } from "../src/session/acp/send-approval"

const options = [
  { kind: "allow_once", optionId: "fixture:allow-once", name: "Allow" },
  { kind: "reject_once", optionId: "fixture:reject-once", name: "Deny" },
  { kind: "allow_always", optionId: "fixture:allow-always", name: "Always" },
] as const
const rawInput = {
  kind: "command",
  command: "  printf 'fixture'  ",
  cwd: "/fixture",
  reason: "Review me",
  rejectEffect: "decline",
}
const request = (raw: unknown = rawInput, sessionId = "id") => ({
  sessionId,
  toolCall: { toolCallId: "tool", rawInput: raw },
  options: [...options],
})

test("only an exact live command can be answered; rejects setup, invalid and concurrent requests", async () => {
  const broker = sendApproval({
    sessionID: "id",
    attemptID: "attempt",
    policyCurrent: () => true,
    deadline: () => Date.now() + 120_000,
  })
  expect(await broker.requestPermission(request())).toEqual(cancelled())
  broker.written()
  for (const raw of [
    Object.create(rawInput),
    [],
    { ...rawInput, kind: "other" },
    { ...rawInput, command: " " },
    { ...rawInput, command: "界".repeat(1366) },
    { ...rawInput, command: "a\x1bb" },
    { ...rawInput, cwd: "relative" },
    { ...rawInput, cwd: "/fixture\u202e" },
    { ...rawInput, reason: "é".repeat(257) },
    { kind: rawInput.kind, command: rawInput.command, cwd: rawInput.cwd },
    { ...rawInput, rejectEffect: null },
    { ...rawInput, rejectEffect: "reject_once" },
  ]) {
    expect(await broker.requestPermission(request(raw))).toEqual(cancelled())
    expect(broker.pending()).toBeNull()
  }
  expect(await broker.requestPermission(request(rawInput, "other"))).toEqual(cancelled())
  expect(await broker.requestPermission({ ...request(), options: [options[0]] })).toEqual(cancelled())
  expect(
    await broker.requestPermission({
      ...request(),
      options: [options[0], { ...options[1], optionId: options[0].optionId }],
    }),
  ).toEqual(cancelled())
  for (const [rejectEffect, decision, optionId] of [
    ["decline", "allow-once", options[0].optionId],
    ["decline", "deny", options[1].optionId],
    ["cancel", "deny", options[1].optionId],
  ] as const) {
    // The reject option is labeled "Deny" for both effects; only rawInput determines the effect.
    const result = broker.requestPermission(request({ ...rawInput, rejectEffect }))
    const pending = broker.pending()!
    expect(pending).toMatchObject({ ...rawInput, rejectEffect, attemptID: "attempt" })
    expect(await broker.requestPermission(request())).toEqual(cancelled())
    expect(broker.reply(crypto.randomUUID(), decision)).toBe(false)
    expect(broker.pending()).toBe(pending)
    expect(broker.reply(pending.requestID, decision)).toBe(true)
    expect(broker.pending()).toBeNull()
    expect(broker.reply(pending.requestID, decision)).toBe(false)
    expect(await result).toEqual({ outcome: { outcome: "selected", optionId } })
  }
  const result = broker.requestPermission(request())
  broker.close()
  expect(await result).toEqual(cancelled())
  expect(await broker.requestPermission(request())).toEqual(cancelled())
})

test("expires at the budget boundary, refuses insufficient headroom, and closes on policy changes", async () => {
  jest.useFakeTimers()
  try {
    const deadline = Date.now() + 6_250
    let current = true
    const open = (until = deadline) => {
      const broker = sendApproval({
        sessionID: "id",
        attemptID: "attempt",
        policyCurrent: () => current,
        deadline: () => until,
      })
      broker.written()
      return broker
    }
    expect(await open(Date.now() + 5_999).requestPermission(request())).toEqual(cancelled())
    const broker = open()
    const result = broker.requestPermission(request())
    const pending = broker.pending()!
    expect(pending.expiresAt).toBe(deadline - 5_000)
    jest.advanceTimersByTime(1_250)
    expect(broker.reply(pending.requestID, "allow-once")).toBe(false)
    expect(await result).toEqual(cancelled())
    expect(broker.uncertain()).toBe(true)

    const changed = open(Date.now() + 120_000)
    const waiting = changed.requestPermission(request())
    const approval = changed.pending()!
    expect(approval.expiresAt - Date.now()).toBe(45_000)
    current = false
    expect(changed.reply(approval.requestID, "allow-once")).toBe(false)
    expect(changed.pending()).toBeNull()
    expect(changed.uncertain()).toBe(true)
    expect(await waiting).toEqual(cancelled())
  } finally {
    jest.useRealTimers()
  }
})

test("approval tokens accept only an exact bearer match", () => {
  const token = "ab".repeat(32)
  const digest = approvalDigest(token)
  expect(matchesApprovalToken(token, digest)).toBe(true)
  expect(matchesApprovalToken("0".repeat(64), digest)).toBe(false)
  expect(matchesApprovalToken(token + "\n", digest)).toBe(false)
  expect(matchesApprovalToken(undefined, digest)).toBe(false)
})
