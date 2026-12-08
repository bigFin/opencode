import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createHash } from "node:crypto"
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DIALOG_INSET, DialogButtons, DialogHeader, DialogLayout, dialogWidth, useDialog } from "../ui/dialog"
import { Locale } from "../util/locale"
import { sameFirstSendPolicy, type FirstSendPolicy } from "./external-first-send-policy"

export type FirstSendDestination = Readonly<{
  server: string
  projectID: string
  directory: string
  adapterID: string
  externalSessionID: string
  sessionID: string
}>

type Draft = FirstSendDestination & { readonly text: string }
type Review = Draft & { readonly reviewID: string; readonly expiresAt: number; readonly policy: FirstSendPolicy }
const stopReasons = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const
type Receipt =
  | { status: "not-started" | "reserved" | "unknown" | "legacy-receipt" }
  | {
      status: "not-attempted"
      reason?: "busy" | "missing" | "unsupported" | "refused" | "setup-failed" | "policy-changed" | "policy-unverified"
    }
  | { status: "acknowledged"; stopReason: (typeof stopReasons)[number] }
  | { status: "prior-attempt"; outcome: "unknown" | "acknowledged" }

// A UI contract, not a wire contract. Only a verified, scoped capability may
// report a definite pre-dispatch refusal. A thrown confirm is always ambiguous.
export type ExternalFirstSendCapability = {
  receipt(destination: FirstSendDestination, signal: AbortSignal): Promise<Receipt>
  review(draft: Draft, signal: AbortSignal): Promise<{ status: "ready"; review: Review } | Receipt>
  confirm(review: Review): Promise<Receipt>
} & (
  | { statusOnly: true; initialReceipt: Receipt; policy?: never }
  | { statusOnly?: never; initialReceipt?: never; policy: FirstSendPolicy }
)

type Final = Extract<Receipt, { status: "acknowledged" | "prior-attempt" }> | { status: "unknown" | "legacy-receipt" }
type Attempt = Final | { status: "submitting" }

// Retained by the app, keyed by server and canonical target (not wrapper ID).
// A route change cannot forget an in-flight or ambiguous confirm.
export function createFirstSendAttempt() {
  const [get, set] = createSignal<Attempt>()
  return { get, set, consumed: new Set<string>() }
}

const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex")

function final(receipt: Receipt): Final | undefined {
  switch (receipt.status) {
    case "unknown":
    case "legacy-receipt":
      return { status: receipt.status }
    case "prior-attempt":
      return receipt.outcome === "unknown" || receipt.outcome === "acknowledged" ? receipt : { status: "unknown" }
    case "acknowledged":
      return stopReasons.includes(receipt.stopReason) ? receipt : { status: "unknown" }
  }
}

function message(receipt: Receipt | Attempt | undefined) {
  switch (receipt?.status) {
    case "submitting":
      return "Waiting for the harness to acknowledge the confirmed send…"
    case "reserved":
      return "The first send is reserved. Read its status before taking a fresh review."
    case "not-attempted":
      if (receipt.reason === "busy")
        return "No prompt was attempted. Close the session in its original harness, then take a fresh review."
      if (receipt.reason === "policy-changed")
        return "No prompt was attempted. The harness policy changed. Reopen this session to check the current policy."
      if (receipt.reason === "policy-unverified")
        return "No prompt was attempted. The harness policy could not be verified. Check the server policy before taking a fresh review."
      return "No prompt was attempted. Take a fresh review before sending."
    case "unknown":
      return "The harness may have received this message. It wasn’t resent."
    case "prior-attempt":
      return receipt.outcome === "unknown"
        ? "An earlier wrapper already attempted the first send. Its outcome is unknown. Do not resend."
        : "The harness acknowledged an earlier wrapper’s first send. This does not certify task success."
    case "acknowledged":
      return `The harness acknowledged the first send (${receipt.stopReason}). This does not certify task success.`
    case "legacy-receipt":
      return "Older local receipt data prevents verifying whether sending is safe."
  }
}

export function ExternalFirstSend(props: {
  destination: FirstSendDestination
  harness: string
  capability: ExternalFirstSendCapability
  attempt: ReturnType<typeof createFirstSendAttempt>
  current: () => boolean
}) {
  const dialog = useDialog()
  const theme = useTheme()
  const lifetime = new AbortController()
  const [draft, setDraft] = createSignal("")
  const [receipt, setReceipt] = createSignal<Receipt>()
  const [working, setWorking] = createSignal(false)
  const [needsStatus, setNeedsStatus] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  const [editor, setEditor] = createSignal<TextareaRenderable>()
  let activeReview: symbol | undefined
  let pendingReview: AbortController | undefined
  let revision = 0
  const current = () => !lifetime.signal.aborted && props.current()
  const editable = () =>
    !props.capability.statusOnly &&
    !!props.capability.policy &&
    !needsStatus() &&
    !props.attempt.get() &&
    (receipt()?.status === "not-started" || receipt()?.status === "not-attempted")
  onCleanup(() => {
    lifetime.abort()
    pendingReview?.abort()
    if (activeReview && dialog.key === activeReview) dialog.clear()
  })

  function remember(value: Receipt) {
    const known = final(value)
    const previous = props.attempt.get()
    if (known && (!previous || (previous.status === "unknown" && known.status !== "unknown"))) {
      props.attempt.set(known)
    }
    setReceipt(value)
  }

  async function read() {
    if (!current() || working() || props.attempt.get()?.status === "submitting") return
    setWorking(true)
    setNotice(undefined)
    try {
      const value = await props.capability.receipt(props.destination, lifetime.signal)
      if (current()) {
        remember(value)
        setNeedsStatus(false)
      }
    } catch {
      if (current()) setNotice("Could not read the first-send status. No prompt was sent by this read.")
    } finally {
      if (current()) setWorking(false)
    }
  }
  onMount(() => {
    if (props.capability.initialReceipt) remember(props.capability.initialReceipt)
    else void read()
  })

  async function confirm(value: Review, key: symbol) {
    if (!current() || !editable() || activeReview !== key || dialog.key !== key) return
    if (!sameFirstSendPolicy(props.capability.policy, value.policy)) {
      setNotice("The harness policy changed. No prompt was sent.")
      dialog.clear()
      return
    }
    if (value.expiresAt <= Date.now()) {
      setNotice("This review expired. Take a fresh review.")
      dialog.clear()
      return
    }
    const attempt = props.attempt
    const digest = tokenDigest(value.reviewID)
    if (attempt.consumed.has(digest)) return
    attempt.consumed.add(digest)
    attempt.set({ status: "submitting" })
    dialog.clear()
    try {
      const outcome = await props.capability.confirm(value)
      if (outcome.status === "not-attempted") {
        if (current()) {
          setReceipt(outcome)
          setNeedsStatus(true)
        }
        attempt.set(undefined)
      } else {
        attempt.set(final(outcome) ?? { status: "unknown" })
      }
    } catch {
      attempt.set({ status: "unknown" })
      // The confirm reply was lost or untrustworthy. Only read status; a
      // negative or failed read cannot release this local uncertainty lock.
      void read()
    }
  }

  async function review() {
    if (!current() || !editable() || working() || dialog.stack.length) return
    const text = editor()?.plainText ?? draft()
    if (!text.trim() || !text.isWellFormed() || Buffer.byteLength(text) > 32 * 1024) {
      setNotice("Enter nonblank text of at most 32 KiB.")
      return
    }
    const captured = Object.freeze({ ...props.destination, text })
    const editing = revision
    const request = new AbortController()
    pendingReview = request
    setWorking(true)
    setNotice(undefined)
    try {
      const result = await props.capability.review(captured, request.signal)
      if (!current() || pendingReview !== request || !editable() || dialog.stack.length) return
      if (editing !== revision) {
        setNotice("The draft changed. Take a fresh review.")
        return
      }
      if (result.status !== "ready") {
        remember(result)
        return
      }
      const value = result.review
      if (
        !value.reviewID?.trim() ||
        props.attempt.consumed.has(tokenDigest(value.reviewID)) ||
        !Number.isFinite(value.expiresAt) ||
        value.expiresAt <= Date.now() ||
        !sameFirstSendPolicy(props.capability.policy, value.policy) ||
        Object.entries(captured).some(([field, expected]) => value[field as keyof Draft] !== expected)
      ) {
        setNotice("The review did not match this draft, destination, and harness policy. Take a fresh review.")
        return
      }
      const frozen = Object.freeze({
        ...captured,
        reviewID: value.reviewID,
        expiresAt: value.expiresAt,
        policy: Object.freeze({ ...value.policy }),
      })
      const key = Symbol("external first-send review")
      activeReview = key
      dialog.replace(
        () => <FirstSendReview value={frozen} harness={props.harness} onConfirm={() => void confirm(frozen, key)} />,
        () => {
          activeReview = undefined
        },
        { key, size: "large" },
      )
    } catch {
      if (current() && pendingReview === request) setNotice("Could not prepare a review. No prompt was sent.")
    } finally {
      if (pendingReview === request) {
        pendingReview = undefined
        if (current()) setWorking(false)
      }
    }
  }

  Keymap.createLayer(() => ({
    enabled: editable() && !dialog.stack.length,
    commands: [{ bind: "ctrl+e", title: "Review external draft", group: "Session", run: () => void review() }],
  }))
  Keymap.createLayer(() => ({
    enabled: editable() && working() && !dialog.stack.length,
    commands: [
      {
        bind: "escape",
        title: "Cancel preparing review",
        group: "Session",
        run: () => {
          if (!pendingReview) return
          pendingReview.abort()
          pendingReview = undefined
          setWorking(false)
        },
      },
    ],
  }))
  Keymap.createLayer(() => ({
    target: editor,
    enabled: !!editor() && editable() && !dialog.stack.length,
    commands: [{ bind: "return", title: "Insert newline", group: "Editor", run: () => editor()?.insertText("\n") }],
  }))
  const canRead = () => !editable() && !working() && props.attempt.get()?.status !== "submitting"
  Keymap.createLayer(() => ({
    enabled: canRead() && !dialog.stack.length,
    commands: [{ bind: "ctrl+r", title: "Read first-send status", group: "Session", run: () => void read() }],
  }))

  return (
    <box gap={1}>
      <Show when={editable()}>
        <textarea
          height={4}
          initialValue={draft()}
          placeholder="First external message (text only)"
          textColor={theme.text.base}
          focusedTextColor={theme.text.base}
          ref={(value) => {
            setEditor(value)
            queueMicrotask(() => {
              if (current() && !value.isDestroyed && !dialog.stack.length) {
                value.focus()
                value.gotoLineEnd()
              }
            })
          }}
          onContentChange={() => {
            revision++
            setDraft(editor()?.plainText ?? "")
          }}
        />
        <text fg={theme.text.base} onMouseUp={() => void review()}>
          Review draft [Ctrl+E] · Enter inserts a newline
        </text>
      </Show>
      <Show when={working()}>
        <text fg={theme.text.muted}>{editable() ? "Preparing review…" : "Checking first-send status…"}</text>
      </Show>
      <Show when={message(props.attempt.get() ?? receipt())}>
        {(status) => (
          <text fg={theme.text.muted} wrapMode="word">
            {status()}
          </text>
        )}
      </Show>
      <Show when={notice()}>
        {(detail) => (
          <text fg={theme.text.muted} wrapMode="word">
            {detail()}
          </text>
        )}
      </Show>
      <Show when={canRead()}>
        <text fg={theme.text.base} onMouseUp={() => void read()}>
          Read first-send status [Ctrl+R]
        </text>
      </Show>
    </box>
  )
}

function quote(value: string) {
  return JSON.stringify(value).replace(/[\p{Cf}\u2028\u2029]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)
}

function FirstSendReview(props: { value: Review; harness: string; onConfirm: () => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const [active, setActive] = createSignal(0)
  const width = () => Math.min(dialogWidth("large"), dimensions().width - 2) - 2 * DIALOG_INSET
  const disclosure = createMemo(() => {
    if (width() < 32) return []
    const lines: string[] = []
    let text = `Harness policy: ${props.value.policy.disclosure}`
    while (text) {
      const line = Locale.takeWidth(text, width())
      if (!line) return []
      lines.push(line)
      text = text.slice(line.length)
    }
    return lines
  })
  // The dialog starts a quarter of the way down the terminal. Reserve room
  // for its header, gaps, padding, and buttons before sizing the draft pane.
  const available = () => Math.floor(dimensions().height * 0.75) - 7 - disclosure().length
  const fits = () => disclosure().length > 0 && available() >= 2
  const height = () => Math.max(2, Math.min(18, Math.floor(dimensions().height / 2), available()))
  createEffect(() => {
    if (!fits()) setActive(0)
  })
  let scroll: ScrollBoxRenderable | undefined
  const toggle = () => {
    if (fits()) setActive((previous) => 1 - previous)
  }
  const cancel = { label: "Cancel", run: dialog.clear }
  const send = {
    label: "Send once",
    run: () => {
      if (fits()) props.onConfirm()
    },
  }
  const buttons = () => (fits() ? [cancel, send] : [cancel])
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Activate selected action", group: "Dialog", run: () => buttons()[active()]?.run() },
      ...["left", "right", "tab", "shift+tab"].map((bind) => ({
        bind,
        title: "Change selected action",
        group: "Dialog",
        run: toggle,
      })),
      { bind: "pageup", title: "Previous review page", group: "Dialog", run: () => scroll?.scrollBy(-height()) },
      { bind: "pagedown", title: "Next review page", group: "Dialog", run: () => scroll?.scrollBy(height()) },
    ],
  }))
  return (
    <DialogLayout
      header={<DialogHeader title="Review first external message" />}
      buttons={<DialogButtons buttons={buttons()} active={active()} onActive={setActive} />}
    >
      <scrollbox height={height()} ref={(value) => (scroll = value)}>
        <text fg={theme.text.muted} wrapMode="char">
          {[
            `Server: ${quote(props.value.server)}`,
            `Project: ${quote(props.value.directory)} (${quote(props.value.projectID)})`,
            `Harness: ${quote(props.harness)}`,
            `Adapter: ${quote(props.value.adapterID)}`,
            `External ID: ${quote(props.value.externalSessionID)}`,
            `OpenCode session: ${quote(props.value.sessionID)}`,
          ].join("\n")}
        </text>
        <text fg={theme.text.base}>Exact draft (quoted lines; PgUp/PgDn scroll)</text>
        <text fg={theme.text.base} wrapMode="char">
          {props.value.text.split("\n").map(quote).join("\n")}
        </text>
      </scrollbox>
      <Show
        when={fits()}
        fallback={
          <text fg={theme.text.muted} wrapMode="word">
            Enlarge the terminal to read the harness policy before sending.
          </text>
        }
      >
        <text fg={theme.text.base} wrapMode="none">
          {disclosure().join("\n")}
        </text>
      </Show>
    </DialogLayout>
  )
}
