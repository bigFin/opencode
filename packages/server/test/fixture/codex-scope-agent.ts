import { appendFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"

const root = process.argv[2]
const mode = await Bun.file(path.join(root, "scope-mode")).text()
const preview = "synthetic-indexed-preview-must-not-escape"
const stale = "synthetic-stale-native-path-must-not-escape"
const first = "Opaque:Scope/Selected-A"
const second = "opaque:Scope/Selected-B"
const body = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame })
const send = (frame: object) => process.stdout.write(body(frame) + "\n")
const replay = { method: "session/update", params: { sessionId: first, update: { title: preview } } }
const legacy = { method: "_auth/status_update", params: { authStatus: { kind: "none", label: preview } } }
const status = { method: "auth/status_update", params: { state: "not_required" } }
const gatewayLegacy = {
  method: "_auth/status_update",
  params: { authStatus: { kind: "gateway", label: "Custom model gateway", detail: "proof" } },
}
const gatewayAccount = { label: "Custom model gateway", active: true, description: "proof" }
const gatewayModern = {
  method: "auth/status_update",
  params: { state: "authenticated", accounts: [gatewayAccount] },
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(path.join(root, "scope-wire.ndjson"), JSON.stringify({ method, params, pid: process.pid }) + "\n")
  const reply = (result: object) => send({ id, result })
  if (method === "initialize") {
    if (mode === "early") send(status)
    const result = {
      protocolVersion: mode === "protocol" ? 2 : 1,
      agentInfo: { name: "@agentclientprotocol/codex-acp", version: mode === "pin" ? "2.12.0" : "2.13.0" },
      agentCapabilities: { _meta: { authStatus: mode === "gateway-unadvertised" ? undefined : {} } },
      _meta: {
        sessionRead: { supported: true },
        codexSessionReadScope:
          mode === "unadvertised"
            ? undefined
            : mode === "version"
              ? { version: 2 }
              : mode === "extension-extra"
                ? { version: 1, preview }
                : { version: 1 },
      },
    }
    if (mode === "gateway-early") send(gatewayLegacy)
    if (mode === "gateway-coalesced") {
      process.stdout.write(body({ id, result }) + "\n" + body(gatewayLegacy) + "\n")
    } else if (mode === "status-coalesced") {
      // The init reply and a passive status can share a pipe chunk.
      process.stdout.write(body({ id, result }) + "\n" + body(legacy) + "\n")
    } else if (mode === "preanswered") {
      process.stdout.write(body({ id, result }) + "\n" + body({ id: 2, result: { verified: true } }) + "\n")
    } else reply(result)
    continue
  }
  if (method !== "_session/verifyReadScope") throw new Error("Unexpected fixture wire method")
  switch (mode) {
    case "gateway-coalesced":
      send(gatewayModern)
      break
    case "gateway-unadvertised":
    case "gateway-unopted":
      send(gatewayLegacy)
      break
    case "gateway-callback":
      send({ ...gatewayModern, id: null })
      break
    case "gateway-legacy-extra":
      send({
        ...gatewayLegacy,
        params: { authStatus: { ...gatewayLegacy.params.authStatus, account: { email: preview } } },
      })
      break
    case "gateway-legacy-long":
      send({ ...gatewayLegacy, params: { authStatus: { ...gatewayLegacy.params.authStatus, detail: "x".repeat(65) } } })
      break
    case "gateway-modern-extra":
      send({ ...gatewayModern, params: { ...gatewayModern.params, accounts: [{ ...gatewayAccount, email: preview }] } })
      break
    case "gateway-modern-multiple":
      send({ ...gatewayModern, params: { ...gatewayModern.params, accounts: [gatewayAccount, gatewayAccount] } })
      break
    case "gateway-modern-other":
      send({
        ...gatewayModern,
        params: { ...gatewayModern.params, accounts: [{ ...gatewayAccount, description: preview }] },
      })
      break
    case "gateway-modern-inactive":
      send({ ...gatewayModern, params: { ...gatewayModern.params, accounts: [{ ...gatewayAccount, active: false }] } })
      break
    case "gateway-mixed":
      send(gatewayLegacy)
      send(status)
      break
    case "gateway-duplicate":
      send(gatewayLegacy)
      send(gatewayLegacy)
      break
    case "gateway-late":
      process.stdout.write(body({ id, result: { verified: true } }) + "\n" + body(gatewayModern) + "\n")
      continue
    case "gateway-no-scope":
      send(gatewayLegacy)
      send(gatewayModern)
      reply({})
      continue
  }
  if (mode === "timeout") {
    await Bun.sleep(60_000)
    break
  }
  if (mode === "disconnect") break
  if (mode === "malformed") {
    process.stdout.write(`{invalid:${preview}}\n`)
    continue
  }
  if (mode === "utf8") {
    process.stdout.write(Buffer.from([0xff, 10]))
    continue
  }
  if (mode === "oversize") {
    process.stdout.write("x".repeat(256 * 1024 + 1))
    continue
  }
  if (mode === "truncated") {
    process.stdout.write(body({ id, result: { verified: true } }))
    break
  }
  if (mode === "replay") send(replay)
  if (mode === "replay-after") {
    process.stdout.write(body({ id, result: { verified: true } }) + "\n" + body(replay) + "\n")
    continue
  }
  if (mode === "callback") send({ id: 50, method: "session/request_permission", params: {} })
  if (mode === "status-duplicate") {
    send(status)
    send(status)
  }
  if (mode === "status-malformed") send({ ...status, params: { ...status.params, preview } })
  if (mode === "frame-extra") {
    send({ id, result: { verified: true }, preview })
    continue
  }
  if (mode === "wrong-rpc-id") {
    send({ id: 9, result: { verified: true } })
    continue
  }
  if (mode === "false") {
    reply({ verified: false })
    continue
  }
  if (mode === "empty") {
    reply({})
    continue
  }
  if (mode === "result-extra") {
    reply({ verified: true, preview, cwd: stale })
    continue
  }
  if (mode === "duplicate-fields") {
    process.stdout.write(`{"jsonrpc":"2.0","id":${id},"result":{"verified":false,"verif\\u0069ed":true}}\n`)
    continue
  }
  if (
    mode === "malformed-refusal" ||
    mode === "refused" ||
    mode === "stale" ||
    params.cwd !== path.join(root, "selected") ||
    ![first, second].includes(params.sessionId)
  ) {
    send({
      id,
      error: {
        code: -32002,
        message: mode === "malformed-refusal" ? preview : "Session read scope could not be verified",
        data: mode === "malformed-refusal" ? { cwd: stale } : { reason: "scope_not_verified" },
      },
    })
    continue
  }
  if (mode === "status-coalesced") send(status)
  reply({ verified: true })
  if (mode === "bad-exit") process.exitCode = 3
}
