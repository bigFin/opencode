import { type ComponentProps, Match, Show, Switch } from "solid-js"
import { Keymap } from "../context/keymap"
import type { SessionAccess } from "../context/session-access"
import { useTheme } from "../context/theme"
import { ExternalFirstSend } from "./external-first-send"

export function SessionAccessScreen(props: {
  status: SessionAccess
  sessionID: string
  binding?: { harness: string; externalID: string }
  onRetry: () => void
  firstSend?: ComponentProps<typeof ExternalFirstSend>
}) {
  const theme = useTheme()
  const retryable = () => props.status.type === "failed" || props.status.type === "unverified"
  Keymap.createLayer(() => ({
    enabled: retryable(),
    commands: [{ bind: "r", title: "Retry session read", group: "Session", run: props.onRetry }],
  }))
  return (
    <box padding={2} gap={1} flexGrow={1}>
      <Switch>
        <Match when={props.status.type === "pending"}>
          <text fg={theme.text.muted}>Checking session access…</text>
        </Match>
        <Match when={props.status.type === "failed"}>
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            Could not read this session. The composer is unavailable.
          </text>
        </Match>
        <Match when={props.status.type === "unverified"}>
          <text fg={theme.text.feedback.warning.base} wrapMode="word">
            Could not verify that this session is writable. The composer is unavailable.
          </text>
        </Match>
        <Match when={props.status.type === "read-only" && props.status.info}>
          {(info) => (
            <>
              <text fg={theme.text.base} wrapMode="word">
                {info().title || "External session"}
              </text>
              <text fg={theme.text.base}>Read-only external session</text>
              <Show when={props.binding}>
                {(binding) => (
                  <>
                    <text fg={theme.text.base} wrapMode="word">
                      Continues in {binding().harness}
                    </text>
                    <text fg={theme.text.muted} wrapMode="char">
                      External ID: {binding().externalID}
                    </text>
                  </>
                )}
              </Show>
              <text fg={theme.text.muted} wrapMode="word">
                Earlier messages aren’t shown. The harness still has its conversation context.
              </text>
              <Show
                when={props.firstSend}
                keyed
                fallback={
                  <text fg={theme.text.muted} wrapMode="word">
                    Sending from this view is unavailable.
                  </text>
                }
              >
                {(firstSend) => <ExternalFirstSend {...firstSend} />}
              </Show>
            </>
          )}
        </Match>
      </Switch>
      <text fg={theme.text.muted} wrapMode="char">
        OpenCode session: {props.sessionID}
      </text>
      <Show when={retryable()}>
        <text fg={theme.text.base} onMouseUp={props.onRetry}>
          Retry session read [r]
        </text>
      </Show>
    </box>
  )
}
