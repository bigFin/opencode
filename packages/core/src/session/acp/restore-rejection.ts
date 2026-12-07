// Only a known, adapter-specific response or a verified ACP capability may
// produce a reason. Generic JSON-RPC failures (including -32603) prove none.
export class RestoreRejection extends Error {
  constructor(
    readonly reason: "missing" | "busy" | "unsupported" | "refused",
    message: string,
  ) {
    super(message)
  }
}
