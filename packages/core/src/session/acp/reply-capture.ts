import type { Client } from "@agentclientprotocol/sdk"

const MAX_REPLY_BYTES = 32 * 1024

export function replyCapture(sessionID: string) {
  let captureActive = false
  let promptSettled = false
  let escape: "normal" | "escape" | "intermediate" | "csi" | "string" | "string-escape" = "normal"
  let bytes = 0
  let replyText = ""
  let replyTruncated = false
  let trailingHigh = ""
  const update: Client["sessionUpdate"] = (event) => {
    const chunk = event.update
    if (
      !captureActive ||
      promptSettled ||
      replyTruncated ||
      event.sessionId !== sessionID ||
      chunk?.sessionUpdate !== "agent_message_chunk" ||
      chunk.content?.type !== "text" ||
      typeof chunk.content.text !== "string"
    )
      return
    // A peer may split a UTF-16 surrogate pair across two text notifications.
    const text = trailingHigh + chunk.content.text
    const last = text.charCodeAt(text.length - 1)
    trailingHigh = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : ""
    // Strip complete terminal escape sequences, including ones split across
    // notifications. Treat OSC/DCS and similar payloads as opaque until ST.
    for (const char of trailingHigh ? text.slice(0, -1) : text) {
      if (escape === "string" || escape === "string-escape") {
        escape =
          char === "\u009c" || char === "\x07" || (escape === "string-escape" && char === "\\")
            ? "normal"
            : char === "\x1b"
              ? "string-escape"
              : "string"
        continue
      }
      if (char === "\x1b") {
        escape = "escape"
        continue
      }
      if (char === "\u009b" || "\u0090\u0098\u009d\u009e\u009f".includes(char)) {
        escape = char === "\u009b" ? "csi" : "string"
        continue
      }
      if (escape === "escape" || escape === "intermediate") {
        if (escape === "escape" && char === "[") escape = "csi"
        else if (escape === "escape" && "]PX^_".includes(char)) escape = "string"
        else escape = char >= " " && char <= "/" ? "intermediate" : "normal"
        continue
      }
      if (escape === "csi") {
        if (char >= "@" && char <= "~") escape = "normal"
        continue
      }
      if (char !== "\n" && char !== "\t" && /[\p{Cc}\p{Cf}]/u.test(char)) continue
      const safe = char.toWellFormed()
      const length = Buffer.byteLength(safe)
      if (bytes + length > MAX_REPLY_BYTES) {
        replyTruncated = true
        return
      }
      bytes += length
      replyText += safe
    }
  }
  return {
    update,
    written: () => {
      captureActive = true
    },
    settle: () => {
      promptSettled = true
    },
    result: () => ({ ...(replyText && { replyText }), ...(replyTruncated && { replyTruncated: true as const }) }),
  }
}
