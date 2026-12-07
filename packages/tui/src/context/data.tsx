import { createData } from "@opencode/client/solid"
import { withMediaRefs, type LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, on } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { validSessionRead } from "./session-access"
import { useTranscriptMedia } from "../config/flag"

export { locationKey } from "@opencode/client/solid"
export type { FormWithLocation } from "@opencode/client/solid"

export const { use: useData, provider: DataProvider, context: DataContext } = createSimpleContext({
  name: "Data",
  init: (props: { directory: string }) => {
    const client = useClient()
    const transcriptMedia = useTranscriptMedia()
    const data = createData({
      // Only the transcript store reads stored media as `media:<hash>` refs; plugins and other callers keep inline bytes.
      api: () => {
        const api = withMediaRefs(client.api)
        return {
          ...api,
          session: {
            ...api.session,
            // Tabs prefetch concurrently with the authoritative access read.
            // Do not let malformed metadata crash that view before it can fail closed.
            async get(input, options) {
              const info = await api.session.get(input, options)
              if (!validSessionRead(info, input.sessionID)) throw new Error("Invalid session response")
              return info
            },
          },
        }
      },
      event: client.event,
      connection: client.connection,
      directory: props.directory,
      // Live tool events carry screenshots as inline base64, which open tabs would otherwise hold for the whole run.
      // Read per event, so toggling previews applies to new results without a restart.
      omitToolFileData: () => !transcriptMedia(),
    })
    // Turning previews on brings back the screenshots dropped while they were off.
    createEffect(
      on(
        transcriptMedia,
        (preview) => {
          if (preview) void data.session.message.restoreFiles()
        },
        { defer: true },
      ),
    )
    data satisfies Plugin.Context["data"]
    const [generatingTitles, setGeneratingTitles] = createStore<Record<string, boolean | undefined>>({})
    const pendingCreates = new Map<string, Promise<unknown>>()
    return {
      ...data,
      location: {
        ...data.location,
        async sync(ref?: LocationRef) {
          await data.location.syncInfo(ref)
          await Promise.all([data.location.sync(ref), data.location.config.sync(ref)])
        },
      },
      session: {
        ...data.session,
        create(input: Parameters<typeof data.session.create>[0]) {
          const created = data.session.create(input)
          pendingCreates.set(created.id, created.request)
          const clear = () => {
            if (pendingCreates.get(created.id) === created.request) pendingCreates.delete(created.id)
          }
          void created.request.then(clear, clear)
          return created
        },
        waitForCreation: (id: string) => pendingCreates.get(id),
        title: {
          pending: (sessionID: string) => generatingTitles[sessionID] === true,
          async generate(sessionID: string) {
            if (generatingTitles[sessionID]) return
            setGeneratingTitles(sessionID, true)
            await client.api.session
              .update({ sessionID, title: "" })
              .then(() => {
                // The HTTP response can beat the renamed event. Keep pending until the new title is projected locally.
                data.session.invalidate(sessionID)
                return data.session.sync(sessionID)
              })
              .finally(() => setGeneratingTitles(sessionID, undefined))
          },
        },
      },
    }
  },
})
