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
const ordinaryRef = "#/components/schemas/Session.Info"
const sessionPath = "/api/session/{sessionID}"
const restorePath = "/api/experimental/external-session"

export type ApprovalEndpoints = "complete" | "partial"

type Projection = {
  kind: "marked" | "legacy" | "incompatible" | "unknown"
  restore: boolean
  firstSend?: true
  send?: true
  approvalEndpoints?: ApprovalEndpoints
}

function property(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

function at(value: unknown, ...keys: string[]) {
  return keys.reduce<unknown>(property, value)
}

const unknownProjection: Projection = { kind: "unknown", restore: false }

// Recognize the stock response contract, not a server version or an HTTP error.
// Absence is only useful after the document and session GET shape are recognized.
export function classifySessionProjection(document: unknown): Projection {
  const version = property(document, "openapi")
  const info = property(document, "info")
  const paths = property(document, "paths")
  const schemas = at(document, "components", "schemas")
  if (
    typeof version !== "string" ||
    !/^3\.[01]\.\d+$/.test(version) ||
    typeof property(info, "title") !== "string" ||
    typeof property(info, "version") !== "string" ||
    !isRecord(paths) ||
    !isRecord(schemas)
  )
    return unknownProjection

  const get = at(paths, sessionPath, "get")
  const response = at(get, "responses", "200", "content", "application/json", "schema")
  const fields = at(response, "properties", "data", "$ref")
  const envelopeRequired = property(response, "required")
  if (
    property(get, "operationId") !== "session.get" ||
    property(response, "type") !== "object" ||
    !Array.isArray(envelopeRequired) ||
    !envelopeRequired.includes("data")
  )
    return unknownProjection

  const marker = at(schemas, "Session.ReadInfo", "properties", "experimental")
  const required = property(marker, "required")
  const values = at(marker, "properties", "readOnly", "enum")
  if (
    fields === markerRef &&
    Array.isArray(required) &&
    required.includes("readOnly") &&
    Array.isArray(values) &&
    values.length === 1 &&
    values[0] === true
  ) {
    const supports = (segment: string, operation: string) =>
      ["Capability", "Review", "Confirm", "Status"].every(
        (name) =>
          at(paths, `${restorePath}/${segment}-${name.toLowerCase()}`, "post", "operationId") ===
          `experimental.externalSession.${operation}${name}`,
      )
    const send = supports("send", "send")
    const approvalRoutes = ["Pending", "Reply"].map((name) => ({
      name,
      path: `${restorePath}/send-approval-${name.toLowerCase()}`,
    }))
    const approvalEndpoints = approvalRoutes.some(({ path }) => Object.hasOwn(paths, path))
      ? send &&
        approvalRoutes.every(
          ({ name, path }) =>
            at(paths, path, "post", "operationId") === `experimental.externalSession.sendApproval${name}`,
        )
        ? "complete"
        : "partial"
      : undefined
    return {
      kind: "marked",
      restore: isRecord(at(paths, restorePath, "get")) && isRecord(at(paths, `${restorePath}/open`, "post")),
      ...(supports("first-send", "firstSend") && { firstSend: true }),
      ...(send && { send: true }),
      ...(approvalEndpoints && { approvalEndpoints }),
    }
  }

  if (Object.keys(paths).some((path) => path === restorePath || path.startsWith(`${restorePath}/`)))
    return { kind: "incompatible", restore: false }

  const ordinary = schemas["Session.Info"]
  const ordinaryProperties = property(ordinary, "properties")
  const ordinaryRequired = property(ordinary, "required")
  if (
    fields === ordinaryRef &&
    !Object.hasOwn(schemas, "Session.ReadInfo") &&
    property(ordinary, "type") === "object" &&
    isRecord(ordinaryProperties) &&
    !Object.hasOwn(ordinaryProperties, "experimental") &&
    Array.isArray(ordinaryRequired) &&
    ["id", "projectID", "cost", "tokens", "time", "location"].every(
      (key) => ordinaryRequired.includes(key) && isRecord(ordinaryProperties[key]),
    )
  )
    return { kind: "legacy", restore: false }
  return unknownProjection
}

async function readSessionAccess(api: OpenCodeClient, sessionID: string, signal: AbortSignal): Promise<ReadResult> {
  const info = await api.session.get({ sessionID }, { signal })
  if (!validSessionRead(info, sessionID)) return { type: "unverified" }
  return { type: info.experimental?.readOnly === true ? "read-only" : "unmarked", info }
}

export function validSessionRead(info: SessionReadInfo | undefined, sessionID: string): info is SessionReadInfo {
  return info?.id === sessionID && Option.isSome(decodeSession(info))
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
  const [projection, setProjection] = createSignal<{ server: Origin; result: Projection }>()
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
        if (response.ok) return classifySessionProjection(await response.json())
        await response.body?.cancel()
        return unknownProjection
      })
      .catch(() => unknownProjection)
      .then((result) => {
        if (!controller.signal.aborted && sameOrigin(server))
          setProjection({ server, result: signal.aborted ? unknownProjection : result })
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
    return capability.result.kind === "marked" || capability.result.kind === "legacy"
      ? { type: "ordinary", info: value.result.info }
      : { type: "unverified" }
  }

  return {
    status,
    connectionGuard() {
      const server = origin()
      return () => !!server && sameOrigin(server)
    },
    writeGuard() {
      const request = target()
      return () => !!request && target() === request && status().type === "ordinary"
    },
    supported: () => {
      const value = projection()
      return !!value?.result.restore && sameOrigin(value.server)
    },
    firstSendSupported: () => {
      const value = projection()
      return !!value?.result.firstSend && sameOrigin(value.server)
    },
    sendSupported: () => {
      const value = projection()
      return !!value?.result.send && sameOrigin(value.server)
    },
    approvalEndpoints: () => {
      const value = projection()
      if (value && sameOrigin(value.server)) return value.result.approvalEndpoints
    },
    retry() {
      const capability = projection()
      if (capability?.result.kind !== "marked" || !sameOrigin(capability.server)) retryProjection((count) => count + 1)
      retryRead((count) => count + 1)
    },
    ordinary() {
      const result = status()
      return result.type === "ordinary" ? result.info : undefined
    },
  }
}
