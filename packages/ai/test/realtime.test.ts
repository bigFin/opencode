import { describe, expect } from "bun:test"
import { Effect, Redacted } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { Realtime } from "../src/experimental.js"
import { it } from "./lib/effect.js"
import { dynamicResponse } from "./lib/http.js"

describe("experimental Realtime", () => {
  it.effect("connects OpenAI GPT-Live, OpenAI Realtime, xAI Grok Voice, and Google Gemini Live", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1760000000_000)

      expect(
        yield* Realtime.connect({
          engine: Realtime.engines[0],
          model: "gpt-live-1",
          apiKey: Redacted.make("sk-openai"),
          session: { instructions: "Be concise.", voice: "marin" },
          transport: { type: "webrtc", sdp: "v=0\r\no=offer\r\n", dcid: 4 },
        }),
      ).toEqual({ type: "webrtc", sdp: "v=0\r\no=live-answer\r\n" })

      expect(
        yield* Realtime.connect({
          engine: Realtime.engines[1],
          model: "gpt-realtime-2.1",
          apiKey: Redacted.make("sk-openai"),
          session: { type: "realtime", instructions: "Brief." },
          transport: { type: "webrtc", sdp: "v=0\r\no=offer\r\n", dcid: 4 },
        }),
      ).toEqual({ type: "webrtc", sdp: "v=0\r\no=rtc-answer\r\n" })

      expect(
        yield* Realtime.connect({
          engine: Realtime.engines[1],
          model: "gpt-realtime-2.1",
          apiKey: Redacted.make("sk-openai"),
          session: { type: "realtime", instructions: "Brief." },
          transport: { type: "websocket" },
        }),
      ).toEqual({
        type: "websocket",
        url: "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
        token: "ek_1",
        expiresAt: 1760000060,
      })

      expect(
        yield* Realtime.connect({
          engine: Realtime.engines[2],
          model: "grok-voice-3.0",
          apiKey: Redacted.make("xai-key"),
          session: { voice: "ara" },
          transport: { type: "websocket" },
        }),
      ).toEqual({
        type: "websocket",
        url: "wss://api.x.ai/v1/realtime?model=grok-voice-3.0",
        token: "ek_2",
        expiresAt: 1760000120,
      })

      expect(
        yield* Realtime.connect({
          engine: Realtime.engines[3],
          model: "gemini-3.8-live",
          apiKey: Redacted.make("gemini-key"),
          session: {
            generationConfig: { responseModalities: ["AUDIO"] },
            systemInstruction: { parts: [{ text: "Brief." }] },
          },
          transport: { type: "websocket" },
        }),
      ).toEqual({
        type: "websocket",
        url: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained",
        token: "auth_tokens/ek_3",
        expiresAt: 1760000060,
      })
    }).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const req = yield* HttpClientRequest.toWeb(input.request).pipe(Effect.orDie)
            if (req.url === "https://api.openai.com/v1/live/sessions") {
              expect(req.headers.get("authorization")).toBe("Bearer sk-openai")
              expect(JSON.parse(input.text)).toEqual({
                session: { instructions: "Be concise.", voice: "marin", model: "gpt-live-1" },
                transport: { type: "webrtc", sdp: "v=0\r\no=offer\r\n", dcid: 4 },
              })
              return input.respond(
                JSON.stringify({ session: { id: "s1" }, transport: { sdp: "v=0\r\no=live-answer\r\n" } }),
              )
            }
            if (req.url === "https://api.openai.com/v1/realtime/calls?dcid=4") {
              expect(req.headers.get("authorization")).toBe("Bearer sk-openai")
              const boundary = input.text.slice(2, input.text.indexOf("\r\n"))
              const form = yield* Effect.promise(() =>
                new Response(input.text, {
                  headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
                }).formData(),
              )
              expect(form.get("sdp")).toBe("v=0\r\no=offer\r\n")
              expect(JSON.parse(String(form.get("session")))).toEqual({
                type: "realtime",
                instructions: "Brief.",
                model: "gpt-realtime-2.1",
              })
              return input.respond("v=0\r\no=rtc-answer\r\n", { headers: { "content-type": "application/sdp" } })
            }
            if (req.url === "https://api.openai.com/v1/realtime/client_secrets") {
              expect(req.headers.get("authorization")).toBe("Bearer sk-openai")
              expect(JSON.parse(input.text)).toEqual({
                expires_after: { anchor: "created_at", seconds: 60 },
                session: { type: "realtime", instructions: "Brief.", model: "gpt-realtime-2.1" },
              })
              return input.respond(JSON.stringify({ value: "ek_1", expires_at: 1760000060 }))
            }
            if (req.url === "https://generativelanguage.googleapis.com/v1beta/auth_tokens") {
              expect(req.headers.get("x-goog-api-key")).toBe("gemini-key")
              expect(req.headers.get("authorization")).toBeNull()
              expect(JSON.parse(input.text)).toEqual({
                uses: 1,
                expireTime: "2025-10-09T09:23:20.000Z",
                newSessionExpireTime: "2025-10-09T08:54:20.000Z",
                bidiGenerateContentSetup: {
                  generationConfig: { responseModalities: ["AUDIO"] },
                  systemInstruction: { parts: [{ text: "Brief." }] },
                  model: "models/gemini-3.8-live",
                },
              })
              return input.respond(JSON.stringify({ name: "auth_tokens/ek_3" }))
            }
            expect(req.url).toBe("https://api.x.ai/v1/realtime/client_secrets")
            expect(req.headers.get("authorization")).toBe("Bearer xai-key")
            expect(JSON.parse(input.text)).toEqual({ expires_after: { seconds: 60 } })
            return input.respond(JSON.stringify({ value: "ek_2", expires_at: 1760000120 }))
          }),
        ),
      ),
    ),
  )

  it.effect("rejects unsupported transports before network I/O", () =>
    Effect.gen(function* () {
      const liveWs = yield* Realtime.connect({
        engine: Realtime.engines[0],
        model: "gpt-live-1",
        apiKey: Redacted.make("k"),
        transport: { type: "websocket" },
      }).pipe(Effect.flip)
      const grokRtc = yield* Realtime.connect({
        engine: Realtime.engines[2],
        model: "grok-voice-3.0",
        apiKey: Redacted.make("k"),
        transport: { type: "webrtc", sdp: "v=0" },
      }).pipe(Effect.flip)
      const geminiRtc = yield* Realtime.connect({
        engine: Realtime.engines[3],
        model: "gemini-3.8-live",
        apiKey: Redacted.make("k"),
        transport: { type: "webrtc", sdp: "v=0" },
      }).pipe(Effect.flip)
      expect([liveWs.reason._tag, grokRtc.reason._tag, geminiRtc.reason._tag]).toEqual([
        "InvalidRequest",
        "InvalidRequest",
        "InvalidRequest",
      ])
    }).pipe(Effect.provide(dynamicResponse(() => Effect.die("unsupported transport reached the network")))),
  )

  it.effect("supports in-band GPT-Live WebRTC without dcid and overrides delegated Responses model", () =>
    Effect.gen(function* () {
      const result = yield* Realtime.connect({
        engine: Realtime.engines[0],
        model: "gpt-live-1",
        apiKey: Redacted.make("azure-key"),
        baseURL: "https://example-resource.services.ai.azure.com/openai/v1/",
        dataChannel: "in-band",
        delegationModel: "gpt-6.2-sol",
        session: {
          instructions: "Be brief.",
          delegation: {
            type: "responses",
            responses: {
              model: "gpt-6.1-sol",
              instructions: "Delegator instructions.",
              tools: [{ type: "function", name: "list_sessions" }],
              reasoning: { effort: "low" },
            },
          },
        },
        transport: { type: "webrtc", sdp: "v=0\r\no=azure-offer\r\n" },
      })
      expect(result).toEqual({ type: "webrtc", sdp: "v=0\r\no=azure-answer\r\n" })
    }).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const req = yield* HttpClientRequest.toWeb(input.request).pipe(Effect.orDie)
            expect(req.url).toBe("https://example-resource.services.ai.azure.com/openai/v1/live/sessions")
            expect(req.headers.get("authorization")).toBe("Bearer azure-key")
            expect(JSON.parse(input.text)).toEqual({
              session: {
                instructions: "Be brief.",
                model: "gpt-live-1",
                delegation: {
                  type: "responses",
                  responses: {
                    model: "gpt-6.2-sol",
                    instructions: "Delegator instructions.",
                    tools: [{ type: "function", name: "list_sessions" }],
                    reasoning: { effort: "low" },
                  },
                },
              },
              transport: { type: "webrtc", sdp: "v=0\r\no=azure-offer\r\n" },
            })
            return input.respond(
              JSON.stringify({ session: { id: "live_1" }, transport: { sdp: "v=0\r\no=azure-answer\r\n" } }),
            )
          }),
        ),
      ),
    ),
  )

  it.effect("leaves client delegation and non-Live protocols untouched by delegationModel", () =>
    Effect.gen(function* () {
      yield* Realtime.connect({
        engine: Realtime.engines[0],
        model: "gpt-live-1",
        apiKey: Redacted.make("azure-key"),
        baseURL: "https://example-resource.openai.azure.com/openai/v1",
        dataChannel: "in-band",
        delegationModel: "gpt-6.2-sol",
        session: { delegation: { type: "client" } },
        transport: { type: "webrtc", sdp: "v=0" },
      })
      yield* Realtime.connect({
        engine: Realtime.engines[1],
        model: "gpt-realtime-2.1",
        apiKey: Redacted.make("sk-openai"),
        delegationModel: "gpt-6.2-sol",
        session: { delegation: { type: "responses", responses: { model: "gpt-6.1-sol" } } },
        transport: { type: "websocket" },
      })
    }).pipe(
      Effect.provide(
        dynamicResponse((input) =>
          Effect.gen(function* () {
            const req = yield* HttpClientRequest.toWeb(input.request).pipe(Effect.orDie)
            const body = JSON.parse(input.text)
            if (req.url.endsWith("/live/sessions")) {
              expect(body.session).toEqual({ model: "gpt-live-1", delegation: { type: "client" } })
              return input.respond(JSON.stringify({ session: { id: "s1" }, transport: { sdp: "v=0 answer" } }))
            }
            expect(body.session).toEqual({
              model: "gpt-realtime-2.1",
              delegation: { type: "responses", responses: { model: "gpt-6.1-sol" } },
            })
            return input.respond(JSON.stringify({ value: "ek_1", expires_at: 1760000060 }))
          }),
        ),
      ),
    ),
  )

  it.effect("rejects explicit dcid for in-band GPT-Live sessions before network I/O", () =>
    Effect.gen(function* () {
      const error = yield* Realtime.connect({
        engine: Realtime.engines[0],
        model: "gpt-live-1",
        apiKey: Redacted.make("azure-key"),
        baseURL: "https://example-resource.openai.azure.com/openai/v1",
        dataChannel: "in-band",
        transport: { type: "webrtc", sdp: "v=0", dcid: 4 },
      }).pipe(Effect.flip)
      expect(error.reason._tag).toBe("InvalidRequest")
      expect(error.message).toContain("in-band")
    }).pipe(Effect.provide(dynamicResponse(() => Effect.die("dcid request reached the network")))),
  )
})
