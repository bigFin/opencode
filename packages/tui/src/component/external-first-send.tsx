import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import type { REJECT_EFFECT_APPROVAL_MODE } from "@opencode/schema/harness-policy"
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
type AttemptIdentity = { readonly turn?: number; readonly attemptID?: string }
type Review = Draft &
  AttemptIdentity & { readonly reviewID: string; readonly expiresAt: number; readonly policy: FirstSendPolicy }
const stopReasons = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const
type StopReason = (typeof stopReasons)[number]
type Prior = { priorTurn?: number; priorStopReason?: StopReason; priorAttemptID?: string }
type Acknowledged = { status: "acknowledged"; stopReason: StopReason; multiTurn?: boolean }
type Receipt = AttemptIdentity &
  (
    | { status: "not-started" | "unknown" | "legacy-receipt" }
    | ({ status: "reserved" } & Prior)
    | ({
        status: "not-attempted"
        reason?:
          | "busy"
          | "missing"
          | "unsupported"
          | "refused"
          | "setup-failed"
          | "policy-changed"
          | "policy-unverified"
      } & Prior)
    | (Acknowledged & { replyText?: string; replyTruncated?: true })
    | { status: "prior-attempt"; outcome: "unknown" | "acknowledged" }
  )

export type SendOffer = {
  policy: FirstSendPolicy
  nextTurn?: number
  multiTurn?: boolean
  approvalMode?: typeof REJECT_EFFECT_APPROVAL_MODE
}

export type LiveApproval = Readonly<{
  requestID: string
  attemptID: string
  rejectEffect: "decline" | "cancel"
  command: string
  cwd: string
  reason?: string
  expiresAt: number
  reply: (decision: "allow-once" | "deny") => Promise<void>
}>

// A UI contract, not a wire contract. Only a verified, scoped capability may
// report a definite pre-dispatch refusal. A thrown confirm is always ambiguous.
export type ExternalFirstSendCapability = {
  receipt(destination: FirstSendDestination, signal: AbortSignal): Promise<Receipt>
  review(draft: Draft, signal: AbortSignal): Promise<{ status: "ready"; review: Review } | Receipt>
  confirm(
    review: Review,
    approvals?: { signal: AbortSignal; show: (request: LiveApproval | null) => void },
  ): Promise<Receipt>
  discardReview?(review: Review): void
  refresh?(destination: FirstSendDestination, signal: AbortSignal): Promise<SendOffer | undefined>
} & (
  | { statusOnly: true; initialReceipt?: Receipt; policy?: never; nextTurn?: never; multiTurn?: never }
  | ({ statusOnly?: never; initialReceipt?: never } & SendOffer)
)

type Final = AttemptIdentity &
  (Acknowledged | Extract<Receipt, { status: "prior-attempt" }> | { status: "unknown" | "legacy-receipt" })
type Attempt = (Final | (AttemptIdentity & { status: "submitting" })) & { sessionID?: string }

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
      // Keep the receipt across navigation, but never retain its reply text.
      if (stopReasons.includes(receipt.stopReason)) {
        const { status, stopReason, turn, attemptID, multiTurn } = receipt
        return { status, stopReason, ...(turn !== undefined && { turn, attemptID, multiTurn }) }
      }
      return { status: "unknown" }
  }
}

function message(receipt: Receipt | Attempt | undefined) {
  const label = receipt?.turn === undefined ? "" : `Turn ${receipt.turn}: `
  switch (receipt?.status) {
    case "submitting":
      return `${label}Waiting for the harness to acknowledge the confirmed send…`
    case "reserved":
      return receipt.turn === undefined
        ? "The first send is reserved. Read its status before taking a fresh review."
        : `Turn ${receipt.turn} is reserved. Read its status before taking a fresh review.`
    case "not-attempted":
      if (receipt.reason === "busy")
        return `${label}No prompt was attempted. Close the session in its original harness, then take a fresh review.`
      if (receipt.reason === "policy-changed")
        return `${label}No prompt was attempted. The harness policy changed. Reopen this session to check the current policy.`
      if (receipt.reason === "policy-unverified")
        return `${label}No prompt was attempted. The harness policy could not be verified. Check the server policy before taking a fresh review.`
      return `${label}No prompt was attempted. Take a fresh review before sending.`
    case "unknown":
      return `${label}The harness may have received this message. It wasn’t resent.`
    case "prior-attempt":
      if (label)
        return `${label}${receipt.outcome === "unknown" ? "An earlier wrapper attempted this send. Its outcome is unknown. Do not resend." : "The harness acknowledged an earlier wrapper’s send. This does not certify task success."}`
      return receipt.outcome === "unknown"
        ? "An earlier wrapper already attempted the first send. Its outcome is unknown. Do not resend."
        : "The harness acknowledged an earlier wrapper’s first send. This does not certify task success."
    case "acknowledged":
      return `The harness acknowledged ${receipt.turn === undefined ? "the first send" : `Turn ${receipt.turn}`} (${receipt.stopReason}). This does not certify task success.`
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
  const [offer, setOffer] = createSignal<SendOffer | undefined>(props.capability.policy ? props.capability : undefined)
  const [composingNext, setComposingNext] = createSignal(false)
  const [reply, setReply] = createSignal<{ text?: string; truncated?: true; recovered?: true }>()
  const [working, setWorking] = createSignal(false)
  const [needsStatus, setNeedsStatus] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  const [editor, setEditor] = createSignal<TextareaRenderable>()
  let replyScroll: ScrollBoxRenderable | undefined
  const liveEditor = () => {
    const value = editor()
    if (value && !value.isDestroyed) return value
  }
  let activeReview: symbol | undefined
  let pendingReview: AbortController | undefined
  let approvalView: AbortController | undefined
  let approvalDialog: symbol | undefined
  let revision = 0
  const current = () => !lifetime.signal.aborted && props.current()
  const turnAPI = !!props.capability.refresh || props.capability.nextTurn !== undefined
  const editable = () => {
    const next = offer()
    if (!next || needsStatus()) return false
    const value = receipt()
    const retained = props.attempt.get()
    if (composingNext() && next.nextTurn !== undefined && next.nextTurn > 1)
      return afterLocalAcknowledgement(value) && nextTurnAfter(value) === next.nextTurn
    if (retained || (next.nextTurn ?? 1) !== 1) return false
    return value?.status === "not-started" || (value?.status === "not-attempted" && (value.turn ?? 1) === 1)
  }
  onCleanup(() => {
    lifetime.abort()
    approvalView?.abort()
    clearApproval()
    pendingReview?.abort()
    if (activeReview && dialog.key === activeReview) dialog.clear()
  })

  function clearApproval() {
    const key = approvalDialog
    approvalDialog = undefined
    if (key && dialog.key === key) dialog.clear()
  }

  function remember(value: Receipt) {
    const known = final(value)
    const previous = props.attempt.get()
    if (previous?.status === "unknown" && previous.attemptID !== undefined) {
      if (
        known?.status === "acknowledged" &&
        previous.sessionID === props.destination.sessionID &&
        known.attemptID === previous.attemptID &&
        known.turn === previous.turn
      ) {
        props.attempt.set({ ...known, sessionID: props.destination.sessionID })
        setReply({ recovered: true })
      }
    } else if (!turnAPI && known && (!previous || (previous.status === "unknown" && known.status !== "unknown"))) {
      props.attempt.set(known)
    }
    setReceipt(value)
  }

  function nextTurnAfter(value: Receipt | undefined) {
    if (value?.status === "acknowledged" && value.multiTurn && value.turn !== undefined) return value.turn + 1
    if (value?.status === "not-attempted" && value.priorTurn !== undefined) return value.priorTurn + 1
  }

  function afterLocalAcknowledgement(value: Receipt | undefined) {
    const known = props.attempt.get()
    if (!known) return true
    if (known.status !== "acknowledged" || known.sessionID !== props.destination.sessionID) return false
    if (value?.status === "acknowledged") return known.turn === value.turn && known.attemptID === value.attemptID
    if (value?.status === "not-attempted")
      return known.turn === value.priorTurn && known.attemptID === value.priorAttemptID
    return false
  }

  const canComposeNext = () => {
    const value = receipt()
    return (
      !!props.capability.refresh &&
      !composingNext() &&
      !working() &&
      afterLocalAcknowledgement(value) &&
      nextTurnAfter(value) !== undefined &&
      (value?.status === "acknowledged" || !!offer()?.multiTurn)
    )
  }

  async function composeNext() {
    if (!current() || !canComposeNext() || dialog.stack.length) return
    setWorking(true)
    setNotice(undefined)
    try {
      const [next, value] = await Promise.all([
        props.capability.refresh?.(props.destination, lifetime.signal),
        props.capability.receipt(props.destination, lifetime.signal),
      ])
      if (!current()) return
      remember(value)
      if (
        !next?.multiTurn ||
        (next.nextTurn ?? 0) < 2 ||
        nextTurnAfter(value) !== next.nextTurn ||
        !afterLocalAcknowledgement(value)
      ) {
        setNotice("The next turn is not available. No prompt was sent.")
        return
      }
      setOffer(next)
      setDraft("")
      setReply(undefined)
      setNeedsStatus(false)
      setComposingNext(true)
    } catch {
      if (current()) setNotice("Could not check the next turn. No prompt was sent.")
    } finally {
      if (current()) setWorking(false)
    }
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
    if (!sameFirstSendPolicy(offer()?.policy, value.policy)) {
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
    const previous = attempt.get()
    const identity = value.attemptID && {
      turn: value.turn,
      attemptID: value.attemptID,
      sessionID: props.destination.sessionID,
    }
    attempt.set({ status: "submitting", ...identity })
    const approvals = new AbortController()
    approvalView = approvals
    try {
      const confirmation = props.capability.confirm(value, {
        signal: approvals.signal,
        show(request) {
          clearApproval()
          if (!request || !current() || approvals.signal.aborted || request.attemptID !== value.attemptID) return
          const key = Symbol("external command approval")
          approvalDialog = key
          dialog.replace(
            () => (
              <CommandApproval
                request={request}
                reply={(decision) => {
                  if (current() && dialog.key === key && !approvals.signal.aborted) return request.reply(decision)
                  return Promise.resolve()
                }}
              />
            ),
            () => {
              // Closing the view withdraws the UI only, not the ACP prompt.
              if (approvalDialog === key) {
                approvalDialog = undefined
                approvals.abort()
              }
            },
            { key, size: "large" },
          )
        },
      })
      if (dialog.key === key) dialog.clear()
      const outcome = await confirmation
      if (outcome.status === "not-attempted") {
        if (current()) {
          setReceipt({ ...outcome, ...identity })
          setNeedsStatus(true)
        }
        attempt.set(previous)
      } else {
        const known = final(outcome)
        if (
          identity &&
          (outcome.attemptID !== identity.attemptID ||
            outcome.turn !== identity.turn ||
            (known?.status !== "unknown" && known?.status !== "acknowledged"))
        )
          throw new Error("Unmatched send receipt")
        if (current() && outcome.status === "acknowledged" && known?.status === "acknowledged") {
          setReply({ text: outcome.replyText, truncated: outcome.replyTruncated })
          setReceipt(known)
        }
        if (current()) setComposingNext(false)
        attempt.set({ ...(known ?? { status: "unknown" }), ...identity })
      }
    } catch {
      attempt.set({ status: "unknown", ...identity })
      if (current()) setComposingNext(false)
      // The confirm reply was lost or untrustworthy. Only read status; a
      // negative or failed read cannot release this local uncertainty lock.
      void read()
    } finally {
      if (dialog.key === key) dialog.clear()
      clearApproval()
      approvals.abort()
      if (approvalView === approvals) approvalView = undefined
    }
  }

  async function review() {
    if (!current() || !editable() || working() || dialog.stack.length) return
    const text = liveEditor()?.plainText ?? draft()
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
      const discard = () => {
        if (result.status === "ready") props.capability.discardReview?.(result.review)
      }
      if (!current() || pendingReview !== request || !editable() || dialog.stack.length) return discard()
      if (editing !== revision) {
        setNotice("The draft changed. Take a fresh review.")
        return discard()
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
        !sameFirstSendPolicy(offer()?.policy, value.policy) ||
        (turnAPI && (value.turn !== offer()?.nextTurn || !value.attemptID || value.attemptID === value.reviewID)) ||
        Object.entries(captured).some(([field, expected]) => value[field as keyof Draft] !== expected)
      ) {
        setNotice("The review did not match this draft, destination, and harness policy. Take a fresh review.")
        return discard()
      }
      const frozen = Object.freeze({
        ...captured,
        reviewID: value.reviewID,
        expiresAt: value.expiresAt,
        policy: Object.freeze({ ...value.policy }),
        ...(value.attemptID && { attemptID: value.attemptID, turn: value.turn }),
      })
      const key = Symbol("external first-send review")
      activeReview = key
      dialog.replace(
        () => <FirstSendReview value={frozen} harness={props.harness} onConfirm={() => void confirm(frozen, key)} />,
        () => {
          activeReview = undefined
          props.capability.discardReview?.(frozen)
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
    target: liveEditor,
    enabled: !!liveEditor() && editable() && !dialog.stack.length,
    commands: [{ bind: "return", title: "Insert newline", group: "Editor", run: () => liveEditor()?.insertText("\n") }],
  }))
  const canRead = () => !editable() && !working() && props.attempt.get()?.status !== "submitting"
  Keymap.createLayer(() => ({
    enabled: canRead() && !dialog.stack.length,
    commands: [{ bind: "ctrl+r", title: "Read first-send status", group: "Session", run: () => void read() }],
  }))
  Keymap.createLayer(() => ({
    enabled: canComposeNext() && !dialog.stack.length,
    commands: [{ bind: "ctrl+n", title: "Compose next message", group: "Session", run: () => void composeNext() }],
  }))
  Keymap.createLayer(() => ({
    enabled: !!reply()?.text && !dialog.stack.length,
    commands: [
      { bind: "pageup", title: "Previous reply page", group: "Session", run: () => replyScroll?.scrollBy(-6) },
      { bind: "pagedown", title: "Next reply page", group: "Session", run: () => replyScroll?.scrollBy(6) },
    ],
  }))

  const shownReceipt = () => {
    const attempt = props.attempt.get()
    if (attempt?.status === "acknowledged" && attempt.sessionID && attempt.sessionID !== props.destination.sessionID)
      return receipt()
    if (attempt?.status === "acknowledged" && turnAPI && receipt()?.status === "not-attempted" && needsStatus())
      return receipt()
    return attempt ?? receipt()
  }

  return (
    <box gap={1}>
      <Show when={editable()}>
        <textarea
          height={4}
          initialValue={draft()}
          placeholder={
            offer()?.nextTurn ? `Turn ${offer()?.nextTurn} (text only)` : "First external message (text only)"
          }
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
            setDraft(liveEditor()?.plainText ?? "")
          }}
        />
        <text fg={theme.text.base} onMouseUp={() => void review()}>
          Review draft [Ctrl+E] · Enter inserts a newline
        </text>
      </Show>
      <Show when={working()}>
        <text fg={theme.text.muted}>{editable() ? "Preparing review…" : "Checking first-send status…"}</text>
      </Show>
      <Show when={message(shownReceipt())}>
        {(status) => (
          <text fg={theme.text.muted} wrapMode="word">
            {status()}
          </text>
        )}
      </Show>
      <Show when={reply()?.text}>
        {(text) => (
          <box>
            <text fg={theme.text.base}>{`Reply from ${props.harness} (not saved by OpenCode)`}</text>
            <scrollbox
              height={text().length > 160 ? 6 : Math.min(6, Math.max(2, text().split("\n").length))}
              ref={(value) => (replyScroll = value)}
            >
              <text fg={theme.text.base} wrapMode="char">
                {text()}
              </text>
            </scrollbox>
          </box>
        )}
      </Show>
      <Show when={reply()?.truncated}>
        <text fg={theme.text.muted}>Reply shortened to fit the 32 KiB limit.</text>
      </Show>
      <Show when={reply()?.recovered}>
        <text fg={theme.text.muted}>Reply text wasn’t received. Only the acknowledgement was recovered.</text>
      </Show>
      <Show when={canComposeNext()}>
        <text fg={theme.text.base} onMouseUp={() => void composeNext()}>
          Compose next message [Ctrl+N]
        </text>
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

function CommandApproval(props: { request: LiveApproval; reply: (decision: "allow-once" | "deny") => Promise<void> }) {
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const [active, setActive] = createSignal(0)
  const [sending, setSending] = createSignal(false)
  const stopsTurn = () => props.request.rejectEffect === "cancel"
  const denyLabel = () => (stopsTurn() ? "Deny and stop turn" : "Deny")
  const disclosure = () =>
    stopsTurn()
      ? "Denying stops this turn in Codex without undoing prior work. Allow once runs only this command and grants no future permission."
      : "Allow once runs only this command and grants no future permission. Deny refuses it without undoing prior work."
  // Reserve room for wrapped disclosure and actions below the scrollbox.
  const height = () => Math.max(1, Math.min(18, Math.floor(dimensions().height * 0.75) - 14))
  const canAllow = () => dimensions().width >= (stopsTurn() ? 40 : 32) && height() >= 2
  createEffect(() => {
    if (!canAllow()) setActive(0)
  })
  let scroll: ScrollBoxRenderable | undefined
  const choose = async (decision: "allow-once" | "deny") => {
    if (sending() || (decision === "allow-once" && !canAllow()) || Date.now() >= props.request.expiresAt) return
    setSending(true)
    try {
      await props.reply(decision)
    } finally {
      setSending(false)
    }
  }
  const deny = {
    get label() {
      return denyLabel()
    },
    run: () => void choose("deny"),
  }
  const allow = { label: "Allow once", run: () => void choose("allow-once") }
  const buttons = () => (canAllow() ? [deny, allow] : [deny])
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Activate selected action", group: "Dialog", run: () => buttons()[active()]?.run() },
      ...["left", "right", "tab", "shift+tab"].map((bind) => ({
        bind,
        title: "Change selected action",
        group: "Dialog",
        run: () => void setActive((previous) => (canAllow() ? 1 - previous : 0)),
      })),
      { bind: "pageup", title: "Previous approval page", group: "Dialog", run: () => scroll?.scrollBy(-height()) },
      { bind: "pagedown", title: "Next approval page", group: "Dialog", run: () => scroll?.scrollBy(height()) },
    ],
  }))
  return (
    <DialogLayout
      header={<DialogHeader title="External command approval" />}
      buttons={<DialogButtons buttons={buttons()} active={active()} onActive={setActive} />}
    >
      <text fg={theme.text.muted} wrapMode="word">
        {disclosure()}
      </text>
      <scrollbox height={height()} ref={(value) => (scroll = value)}>
        <text fg={theme.text.base} wrapMode="char">{`Command:\n${props.request.command}`}</text>
        <text fg={theme.text.base} wrapMode="char">{`Working directory:\n${props.request.cwd}`}</text>
        <Show when={props.request.reason !== undefined}>
          <text fg={theme.text.base} wrapMode="char">{`Reason:\n${props.request.reason}`}</text>
        </Show>
      </scrollbox>
    </DialogLayout>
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
      header={
        <DialogHeader
          title={
            props.value.turn === undefined
              ? "Review first external message"
              : `Review external message — Turn ${props.value.turn}`
          }
        />
      }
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
