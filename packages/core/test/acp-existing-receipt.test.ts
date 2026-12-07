import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { readReceipt, receiptCandidate, rememberReceipt } from "../src/session/acp/receipt.js"

const target = { directory: "/project", backendID: "fixture", sessionId: "EXACT:Case/001 " }
const receiptModule = fileURLToPath(new URL("../src/session/acp/receipt.ts", import.meta.url))

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "acp-receipt-"))
  const file = join(directory, "disposable.db")
  // Use the repository's generated KV and session DDL, without loading the rest of the app.
  const schema = (await Bun.file(new URL("../src/database/schema.gen.ts", import.meta.url)).text()).replaceAll(
    "\\`",
    "`",
  )
  const ddl = (table: string) => schema.match(new RegExp("CREATE TABLE `" + table + "` \\([\\s\\S]*?\\);"))?.[0]
  try {
    using db = new Database(file)
    db.run(ddl("kv")!)
    db.run(ddl("session_v2")!)
  } catch (cause) {
    await rm(directory, { recursive: true, force: true })
    throw cause
  }
  return { file, [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }) }
}

function remember(db: Database, target: Parameters<typeof receiptCandidate>[0], now: number) {
  return readReceipt(
    db
      .query<{ value: string }, [string, string, number, number]>(rememberReceipt)
      .get(...receiptCandidate(target, now)) ?? undefined,
  )
}

test("reopen returns the same private receipt without creating a Session or a cursor", async () => {
  await using storage = await fixture()
  const first = (() => {
    using db = new Database(storage.file)
    return remember(db, target, 100)
  })()
  using db = new Database(storage.file)
  expect(remember(db, target, 200)).toBe(first)
  expect(db.query("SELECT key, value, time_created, time_updated FROM kv").all()).toEqual([
    { key: receiptCandidate(target, 0)[0], value: JSON.stringify(first), time_created: 100, time_updated: 100 },
  ])
  expect(db.query("SELECT id FROM session_v2").all()).toEqual([])
})

test("directory, workspace including absence, adapter and opaque ID distinguish receipts", async () => {
  await using storage = await fixture()
  using db = new Database(storage.file)
  const ids = [
    target,
    { ...target, directory: "/other-project" },
    { ...target, workspaceID: "workspace-one" },
    { ...target, workspaceID: "workspace-two" },
    { ...target, backendID: "other-adapter" },
    { ...target, sessionId: target.sessionId.trim() },
    { ...target, sessionId: target.sessionId.toLowerCase() },
  ].map((target) => remember(db, target, 100))
  expect(new Set(ids).size).toBe(ids.length)
  expect(remember(db, { ...target, workspaceID: undefined }, 200)).toBe(ids[0])
  expect(() => remember(db, { ...target, sessionId: " \t" }, 300)).toThrow("blank")
  expect(db.query("SELECT key FROM kv").all()).toHaveLength(ids.length)
  expect(db.query("SELECT id FROM session_v2").all()).toEqual([])
})

test("competing processes and a subsequent fresh process reuse one receipt", async () => {
  await using storage = await fixture()
  const source = `
    const { Database } = await import("bun:sqlite")
    const { readReceipt, receiptCandidate, rememberReceipt } = await import(${JSON.stringify(receiptModule)})
    using db = new Database(${JSON.stringify(storage.file)})
    db.run("PRAGMA busy_timeout = 5000")
    const row = db.query(rememberReceipt).get(...receiptCandidate(${JSON.stringify(target)}, Date.now()))
    console.log(readReceipt(row))
  `
  const attempt = async () => {
    const worker = Bun.spawn([process.execPath, "--no-install", "-e", source], { stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(worker.stdout).text(),
      new Response(worker.stderr).text(),
      worker.exited,
    ])
    expect(stderr).toBe("")
    expect(exit).toBe(0)
    return stdout.trim()
  }
  const results = await Promise.all(Array.from({ length: 5 }, attempt))
  expect(new Set(results).size).toBe(1)
  expect(await attempt()).toBe(results[0])
  using db = new Database(storage.file)
  expect(db.query("SELECT key FROM kv").all()).toHaveLength(1)
  expect(db.query("SELECT id FROM session_v2").all()).toEqual([])
})

test("corrupted receipt is not treated as a winner or silently replaced", async () => {
  await using storage = await fixture()
  using db = new Database(storage.file)
  remember(db, target, 100)
  db.run("UPDATE kv SET value = ?", [JSON.stringify("ses_not-a-receipt")])
  expect(() => remember(db, target, 200)).toThrow("Invalid ACP verification receipt")
  expect(db.query("SELECT value FROM kv").get()).toEqual({ value: JSON.stringify("ses_not-a-receipt") })
})
