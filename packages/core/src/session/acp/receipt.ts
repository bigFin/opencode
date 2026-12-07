import { createHash, randomUUID } from "node:crypto"

type Target = {
  readonly directory: string
  readonly workspaceID?: string
  readonly backendID: string
  readonly sessionId: string
}

// A private receipt is not an OpenCode Session ID, a writer lease, or a recovery cursor.
export function exactTargetKey(target: Target) {
  if (!target.sessionId.trim()) throw new Error("ACP external session ID is blank")
  return JSON.stringify([target.directory, target.workspaceID ?? null, target.backendID, target.sessionId])
}

// The fence outlives its wrapper. Retain a digest rather than leaving another
// plaintext copy of the external ID when the wrapper is deleted.
export const firstSendReceiptKey = (canonicalTarget: string) =>
  `acp-first-send-target/v1/${createHash("sha256").update(canonicalTarget).digest("hex")}`

export function receiptCandidate(target: Target, now: number) {
  const key = `acp-existing-receipt/v1/${exactTargetKey(target)}`
  return [key, JSON.stringify(randomUUID()), now, now] as const
}

// Use the existing local KV table, not the Session table or the ACP checkpoint namespace.
// Conflict leaves the first receipt and both timestamps intact; RETURNING makes choosing
// the winner a single SQLite statement even across different server processes.
export const rememberReceipt = `
  INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = kv.value
  RETURNING value
`

export function readReceipt(row: { readonly value: string } | undefined) {
  const id: unknown = row && JSON.parse(row.value)
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    throw new Error("Invalid ACP verification receipt")
  return id
}
