import type { OpenCodeClient, SessionReadInfo } from "@opencode/client"
import { Session } from "@opencode/schema/session"
import { Option, Schema } from "effect"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { isRecord } from "../util/record"
import type { useClient } from "./client"

export type SessionAccess =
  | { type: "pending" | "unverified" | "failed" }
  | { type: "ordinary" | "read-only"; info: SessionReadInfo }

type ReadResult =
  | { type: "pending" | "unverified" | "failed" }
  | { type: "unmarked"; info: SessionReadInfo }
  | { type: "read-only"; info: SessionReadInfo }

const decodeSession = Schema.decodeUnknownOption(Session.ReadInfo)
const markerRef = "#/components/schemas/Session.ReadInfo"

function property(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function at(value: unknown, ...keys: string[]) {
  return keys.reduce<unknown>(property, value)
}

// The catalog and the server version do not establish whether session.get
// supports the marker. Check the advertised GET response, not just the
// presence of a component with the right name.
export function supportsSessionReadOnly(document: unknown) {
  const response = at(
    document,
    "paths",
    "/api/session/{sessionID}",
    "get",
    "responses",
    "200",
    "content",
    "application/json",
    "schema",
  )
  const marker = at(document, "components", "schemas", "Session.ReadInfo", "properties", "experimental")
  const required = property(marker, "required")
  const values = at(marker, "properties", "readOnly", "enum")
  return (
    at(response, "properties", "data", "$ref") === markerRef &&
    Array.isArray(required) &&
    required.includes("readOnly") &&
    Array.isArray(values) &&
    values.length === 1 &&
    values[0] === true
  )
}

async function readSessionAccess(api: OpenCodeClient, sessionID: string, signal: AbortSignal): Promise<ReadResult> {
  const info = await api.session.get({ sessionID }, { signal })
  if (info?.id !== sessionID || Option.isNone(decodeSession(info))) return { type: "unverified" }
  return { type: info.experimental?.readOnly === true ? "read-only" : "unmarked", info }
}

export function createSessionAccess(input: {
  client: ReturnType<typeof useClient>
  sessionID: () => string | undefined
  knownReadOnly: (sessionID: string) => boolean
  onReadOnly: (info: SessionReadInfo) => void
  beforeRead: (sessionID: string) => Promise<unknown> | undefined
}) {
  const origin = createMemo(() => {
    if (input.client.connection.status() !== "connected") return
    return { api: input.client.api, url: input.client.url, headers: input.client.headers }
  })
  type Origin = NonNullable<ReturnType<typeof origin>>
  const sameOrigin = (server: Origin) =>
    origin() === server && input.client.api === server.api && input.client.url === server.url
  const [projection, setProjection] = createSignal<{ server: Origin; supported: boolean }>()
  const [projectionRetry, retryProjection] = createSignal(0)
  createEffect(() => {
    projectionRetry()
    const server = origin()
    if (!server?.url) return
    setProjection(undefined)
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const url = new URL(server.url)
    if (!url.pathname.endsWith("/")) url.pathname += "/"
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    void fetch(new URL("openapi.json", url), { headers: server.headers, signal, redirect: "error" })
      .then(async (response) => {
        if (response.ok) return supportsSessionReadOnly(await response.json())
        await response.body?.cancel()
        return false
      })
      .catch(() => false)
      .then((supported) => {
        if (!controller.signal.aborted && sameOrigin(server)) setProjection({ server, supported })
      })
  })

  const [attempt, retryRead] = createSignal(0)
  const target = createMemo(() => {
    attempt()
    const id = input.sessionID()
    const server = origin()
    if (id && id !== "dummy" && server) return { id, server }
  })
  const [read, setRead] = createSignal<{ target: NonNullable<ReturnType<typeof target>>; result: ReadResult }>()
  createEffect(() => {
    const request = target()
    if (!request) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    void Promise.resolve(input.beforeRead(request.id))
      .then((): Promise<ReadResult> | ReadResult => {
        if (signal.aborted || target() !== request || !sameOrigin(request.server)) return { type: "pending" }
        return readSessionAccess(request.server.api, request.id, signal)
      })
      .catch((): ReadResult => ({ type: "failed" }))
      .then((result) => {
        if (controller.signal.aborted || target() !== request || !sameOrigin(request.server)) return
        if (signal.aborted) {
          setRead({ target: request, result: { type: "failed" } })
          return
        }
        if (result.type === "read-only") input.onReadOnly(result.info)
        setRead({ target: request, result })
      })
  })

  function status(): SessionAccess {
    const request = target()
    const value = read()
    if (!request || value?.target !== request || !sameOrigin(request.server)) return { type: "pending" }
    if (value.result.type !== "unmarked") return value.result
    if (input.knownReadOnly(request.id)) return { type: "unverified" }
    const capability = projection()
    if (capability?.server !== request.server) return { type: "pending" }
    return capability.supported ? { type: "ordinary", info: value.result.info } : { type: "unverified" }
  }

  return {
    status,
    connectionGuard() {
      const server = origin()
      return () => !!server && sameOrigin(server)
    },
    supported: () => {
      const value = projection()
      return !!value?.supported && sameOrigin(value.server)
    },
    retry() {
      const capability = projection()
      if (!capability?.supported || !sameOrigin(capability.server)) retryProjection((count) => count + 1)
      retryRead((count) => count + 1)
    },
    ordinary() {
      const result = status()
      return result.type === "ordinary" ? result.info : undefined
    },
  }
}
