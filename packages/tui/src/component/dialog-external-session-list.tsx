import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET, DialogHeader, DialogLayout } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { Locale } from "../util/locale"

type Scope = { server: string; project: string }
type Harness = { id: string; label: string; canList: boolean; canOpen: boolean }
type Session = { id: string; title?: string; updated?: string }
type Target = Scope & { harnessID: string; externalID: string }
export type ExternalSessionBinding = Target & {
  sessionID: string
  projectID?: string
  history: "available" | "unavailable"
}
export type ExternalOpenFailure = { type: keyof typeof openErrors }
type OpenResult = { type: "opened"; binding: ExternalSessionBinding } | ExternalOpenFailure

// The caller can adopt the verified binding, or leave it in the picker.
// Replace the source object when its server, project or capability changes.
export type ExternalSessionSource = {
  scope: Scope
  harnesses: readonly Harness[]
  list?(
    request: Scope & { harnessID: string; cursor?: string; refresh?: true },
    signal: AbortSignal,
  ): Promise<{ sessions: Session[]; next?: string }>
  open(request: Target, signal: AbortSignal): Promise<OpenResult>
}

export function DialogExternalSessionList(props: {
  source: ExternalSessionSource
  onOpen?: (binding: ExternalSessionBinding, harness: string) => void
}) {
  const theme = useTheme().surface("dialog")
  const [harness, setHarness] = createSignal<Harness>()

  return (
    <>
      <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
        <text fg={theme.text.muted} wrapMode="char">
          Server: {props.source.scope.server}
        </text>
        <text fg={theme.text.muted} wrapMode="char">
          This project: {props.source.scope.project}
        </text>
      </box>
      <Show
        when={harness()}
        keyed
        fallback={
          <DialogSelect
            title="Choose a harness"
            placeholder="Search configured harnesses"
            renderFilter={props.source.harnesses.length > 1}
            options={props.source.harnesses.map((item) => ({ title: item.label, value: item }))}
            onSelect={(option) => setHarness(option.value)}
            emptyView={
              <ExternalStatus message="No external harnesses are available on this server for this project." />
            }
          />
        }
      >
        {(harness) => (
          <DialogHarnessSessions
            source={props.source}
            harness={harness}
            onBack={() => setHarness(undefined)}
            onOpen={props.onOpen}
          />
        )}
      </Show>
    </>
  )
}

function DialogHarnessSessions(props: {
  source: ExternalSessionSource
  harness: Harness
  onBack: () => void
  onOpen?: (binding: ExternalSessionBinding, harness: string) => void
}) {
  const [sessions, setSessions] = createSignal<Session[]>([])
  const [next, setNext] = createSignal<string>()
  const [listing, setListing] = createSignal(false)
  const [listError, setListError] = createSignal(false)
  const [mode, setMode] = createSignal<"list" | "manual" | "review">("list")
  const [reviewFrom, setReviewFrom] = createSignal<"list" | "manual">("list")
  const [draft, setDraft] = createSignal("")
  const [selected, setSelected] = createSignal<string>()
  const [target, setTarget] = createSignal<string>()
  const [opening, setOpening] = createSignal(false)
  const [openError, setOpenError] = createSignal<string>()
  const [binding, setBinding] = createSignal<ExternalSessionBinding>()
  const usedCursors = new Set<string>()
  const requests = new AbortController()
  const signal = requests.signal
  const canList = () => props.harness.canList && props.source.list !== undefined
  const canOpen = () => props.harness.canOpen
  onCleanup(() => requests.abort())

  async function load(cursor?: string, refresh?: true) {
    if (listing() || !props.harness.canList || !props.source.list) return
    if (cursor === undefined) usedCursors.clear()
    else if (usedCursors.has(cursor)) return
    else usedCursors.add(cursor)
    setListing(true)
    setListError(false)
    try {
      const page = await props.source.list(
        { ...props.source.scope, harnessID: props.harness.id, cursor, ...(refresh && { refresh }) },
        signal,
      )
      if (signal.aborted) return
      const rows = new Map((cursor === undefined ? [] : sessions()).map((session) => [session.id, session]))
      for (const session of page.sessions) if (!rows.has(session.id)) rows.set(session.id, session)
      setSessions([...rows.values()])
      setNext(page.next !== undefined && !usedCursors.has(page.next) ? page.next : undefined)
    } catch {
      if (!signal.aborted) {
        setSessions([])
        setNext(undefined)
        setListError(true)
      }
    } finally {
      if (!signal.aborted) setListing(false)
    }
  }
  onMount(() => void load())

  function review(id: string) {
    if (!canOpen() || listing() || !id.trim()) return
    setReviewFrom(mode() === "manual" ? "manual" : "list")
    setTarget(id)
    setOpenError(undefined)
    setMode("review")
  }

  async function open() {
    const externalID = target()
    if (!canOpen() || listing() || opening() || binding() || externalID === undefined) return
    const request = { ...props.source.scope, harnessID: props.harness.id, externalID }
    setOpening(true)
    setOpenError(undefined)
    try {
      const result = await props.source.open(request, signal)
      if (signal.aborted) return
      if (result.type !== "opened") {
        setOpenError(openErrors[result.type])
        return
      }
      const value = result.binding
      if (
        value.server !== request.server ||
        value.project !== request.project ||
        value.harnessID !== request.harnessID ||
        value.externalID !== request.externalID ||
        !value.sessionID.trim()
      ) {
        setOpenError(openErrors["invalid-binding"])
        return
      }
      setBinding(value)
      props.onOpen?.(value, props.harness.label)
    } catch {
      if (!signal.aborted) setOpenError(openErrors.unknown)
    } finally {
      if (!signal.aborted) setOpening(false)
    }
  }

  const options = createMemo(() => {
    const rows = sessions()
    const labels = shortIDs(rows)
    return rows.map((session, index) => ({
      title: displayText(session.title || "Untitled session"),
      footer: [labels[index], session.updated].filter(Boolean).join(" · "),
      value: session.id,
    }))
  })
  const listStatus = () => {
    if (listing()) return "Loading sessions…"
    if (listError())
      return canOpen()
        ? "Could not list sessions. Refresh or enter an exact ID."
        : "Could not list sessions. Try refreshing."
    if (!canList())
      return canOpen()
        ? "This harness does not list sessions. Enter an exact ID."
        : "This harness does not list sessions."
    return "No sessions in this project"
  }
  const back = { bind: "ctrl+b", title: "Back", group: "Dialog" } as const
  const backToInput = () => {
    if (!opening() && !binding()) setMode(reviewFrom())
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: canOpen() && mode() === "review" && !binding(),
    commands: [
      { ...back, run: backToInput },
      { id: "dialog.select.submit", title: "Open existing session", group: "Dialog", run: () => void open() },
    ],
  }))

  return (
    <Show
      when={canOpen() && mode() === "review"}
      fallback={
        <Show
          when={canOpen() && mode() === "manual"}
          fallback={
            <DialogSelect
              title={props.harness.label}
              placeholder="Search external sessions"
              renderFilter={canList()}
              options={options()}
              search={(query) => {
                const needle = query.toLowerCase().trim()
                return options().filter(
                  (row) => row.title.toLowerCase().includes(needle) || row.value.toLowerCase().includes(needle),
                )
              }}
              ref={(ref) => {
                const id = selected()
                if (id !== undefined) ref.moveTo(id)
              }}
              onSelect={
                canOpen()
                  ? (option) => {
                      if (listing()) return
                      setSelected(option.value)
                      review(option.value)
                    }
                  : undefined
              }
              bindings={[{ ...back, run: props.onBack }]}
              footerHints={[{ title: "harnesses", label: "ctrl+b" }]}
              actions={[
                {
                  command: "dialog.external_session.manual",
                  title: "Enter session ID",
                  bind: "ctrl+e",
                  selection: "none",
                  hidden: !canOpen(),
                  disabled: listing(),
                  onTrigger: () => {
                    if (canOpen() && !listing()) setMode("manual")
                  },
                },
                {
                  command: "dialog.external_session.refresh",
                  title: "refresh",
                  bind: "ctrl+g",
                  selection: "none",
                  hidden: !canList(),
                  onTrigger: () => void load(undefined, true),
                },
                {
                  command: "dialog.external_session.more",
                  title: "load more",
                  bind: "ctrl+o",
                  selection: "none",
                  hidden: !next(),
                  onTrigger: () => {
                    const cursor = next()
                    if (cursor !== undefined) void load(cursor)
                  },
                },
              ]}
              emptyView={<ExternalStatus message={listStatus()} error={listError()} />}
              noMatchView={<ExternalStatus message={sessions().length ? "No matching sessions" : listStatus()} />}
              footer={
                <>
                  <Show when={!canOpen()}>
                    <ExternalStatus
                      message="New restores are unavailable for this harness. Find already restored sessions in OpenCode."
                      inset={0}
                    />
                  </Show>
                  <Show when={sessions().length > 0 && (listing() || listError())}>
                    <ExternalStatus message={listStatus()} error={listError()} inset={0} />
                  </Show>
                </>
              }
            />
          }
        >
          <DialogSelect
            title={`Enter session ID · ${props.harness.label}`}
            placeholder="Exact external session ID"
            skipFilter
            options={[{ title: "Review exact ID", value: "review" }]}
            ref={(ref) => ref.setFilter(draft())}
            onFilter={setDraft}
            onSelect={() => review(draft())}
            bindings={[{ ...back, run: () => void setMode("list") }]}
            footerHints={[{ title: "back", label: "ctrl+b" }]}
          />
        </Show>
      }
    >
      <DialogLayout
        header={<DialogHeader title={props.harness.label} />}
        footer={
          binding()
            ? undefined
            : {
                actions: {
                  secondary: [{ title: "Back", key: "ctrl+b", disabled: opening(), onTrigger: backToInput }],
                  primary: [
                    {
                      title: "Open existing session",
                      command: "dialog.select.submit",
                      disabled: opening(),
                      onTrigger: () => void open(),
                    },
                  ],
                },
              }
        }
      >
        <ExternalStatus message={`External ID: ${displayText(target() ?? "")}`} inset={0} />
        <Show when={opening()}>
          <ExternalStatus message="Opening existing session…" inset={0} />
        </Show>
        <Show when={openError()}>{(message) => <ExternalStatus message={message()} error inset={0} />}</Show>
        <Show when={binding()}>
          {(value) => (
            <>
              <ExternalStatus message={`Verified OpenCode session: ${value().sessionID}`} inset={0} />
              <Show when={value().history === "unavailable"}>
                <ExternalStatus
                  message="Earlier messages aren’t shown. The harness still has its conversation context."
                  inset={0}
                />
              </Show>
            </>
          )}
        </Show>
      </DialogLayout>
    </Show>
  )
}

function shortIDs(rows: Session[]) {
  // Compare the rendered prefixes across all loaded rows, not just the latest
  // page or search results. Reserve the ellipsis for generated labels.
  const ids = rows.map((row) =>
    displayText(row.id)
      .trim()
      .normalize("NFC")
      .replace(/[…\p{Default_Ignorable_Code_Point}]/gu, escapeCharacter),
  )
  const labels = ids.map((id) => Locale.truncateWidth(id, 9))
  for (let width = 9; ; width++) {
    const seen = new Set<string>()
    const collisions = new Set<string>()
    for (const label of labels) {
      if (seen.has(label)) collisions.add(label)
      seen.add(label)
    }
    if (!collisions.size) return labels
    // Keep the distinguishing part visible even if opaque IDs share a very
    // long prefix. These row numbers are display-only, never selection keys.
    if (width === 15) return labels.map((label, index) => (collisions.has(label) ? `…#${index + 1}` : label))
    for (let index = 0; index < labels.length; index++) {
      if (collisions.has(labels[index])) labels[index] = Locale.truncateWidth(ids[index], width + 1)
    }
  }
}

// The exact ID remains untouched in the request; only the terminal rendering
// escapes control characters and bidi overrides.
function displayText(value: string) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, escapeCharacter)
}

function escapeCharacter(char: string) {
  return `\\u{${char.codePointAt(0)!.toString(16)}}`
}

const openErrors = {
  busy: "This session is still open in its original harness. Close it there, then try again.",
  "not-found": "This exact session ID was not found. Go back to refresh or enter another ID.",
  unsupported: "This harness cannot restore this session.",
  refused: "The harness refused to open this exact session ID.",
  unavailable: "This server does not offer external restore.",
  "adapter-unavailable": "This harness no longer offers external restore in this project. Reopen Sessions to refresh.",
  "unsupported-location": "External restore is available only in local project directories.",
  "location-not-found": "The server could not resolve this project directory.",
  "invalid-request": "The server could not accept this restore request. Check the exact session ID.",
  unauthorized: "The selected server requires authentication. Reconnect to that server and try again.",
  forbidden: "The selected server does not permit this restore request.",
  unknown: "Could not verify the restore outcome. No prompt was sent. No session view was opened.",
  "invalid-binding": "The server returned a different or incomplete binding. No session view was opened.",
  stale: "The selected server or project changed. No session view was opened.",
}

function ExternalStatus(props: { message: string; error?: boolean; inset?: number }) {
  const theme = useTheme().surface("dialog")
  return (
    <box paddingLeft={props.inset ?? DIALOG_LIST_INSET} paddingRight={props.inset ?? DIALOG_LIST_INSET}>
      <text fg={props.error ? theme.text.feedback.error.base : theme.text.muted} wrapMode="char">
        {props.message}
      </text>
    </box>
  )
}
