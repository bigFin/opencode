import { expect, test } from "bun:test"
import { replyCapture } from "../src/session/acp/reply-capture"

test("captures only written, unsettled, exact-session message text and strips split ANSI sequences", () => {
  const capture = replyCapture("exact")
  const chunk = (
    text: string,
    sessionId = "exact",
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" = "agent_message_chunk",
  ) => capture.update({ sessionId, update: { sessionUpdate, content: { type: "text", text } } })
  chunk("from resume")
  expect(capture.result()).toEqual({})
  capture.written()
  chunk("foreign", "other")
  chunk("thought", "exact", "agent_thought_chunk")
  capture.update({
    sessionId: "exact",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "", mimeType: "image/png" } },
  })
  chunk("\u001b[38;5;")
  chunk("142m\ud83d")
  chunk("\ude00\u009b0m\u001b]8;;https://example.invalid\u001b")
  chunk("\\literal\u001b]8;;\u0007\r\t\u202e\u0000\n")
  capture.settle()
  chunk("late")
  expect(capture.result()).toEqual({ replyText: "😀literal\t\n" })
})

test("counts UTF-8 bytes and never skips a codepoint just to fit later text", () => {
  const capture = replyCapture("exact")
  const chunk = (text: string) =>
    capture.update({
      sessionId: "exact",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    })
  capture.written()
  const text = "😀".repeat(8191) + "x"
  chunk(text)
  expect(capture.result()).toEqual({ replyText: text })
  chunk("😀more")
  chunk("x")
  expect(capture.result()).toEqual({ replyText: text, replyTruncated: true })
})
