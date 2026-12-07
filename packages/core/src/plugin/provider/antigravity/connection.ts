import type { Client, SessionConfigOption } from "@agentclientprotocol/sdk"
import { Schema } from "effect"
import { connect } from "#acp-connection"
import { RestoreRejection } from "../../../session/acp/restore-rejection.js"
import { antigravityCommand } from "./command.js"

const LegacyModels = Schema.Struct({
  currentModelId: Schema.String,
  availableModels: Schema.Array(Schema.Struct({ modelId: Schema.String, name: Schema.String })),
})
const decodeModels = Schema.decodeUnknownSync(LegacyModels)

export async function connectExistingAntigravity(cwd: string, client: Client, signal: AbortSignal, sessionId: string) {
  if (
    typeof sessionId !== "string" ||
    sessionId.length !== 36 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(sessionId)
  )
    throw new RestoreRejection("refused", "Expected the exact Antigravity CLI conversation UUID")
  return connectAntigravity(antigravityCommand, cwd, client, signal, {
    sessionId,
    exact: true,
    requireEcho: true,
    qualify: ({ agentInfo, agentCapabilities }) => {
      // Only this release's resume wire behavior has been qualified. Do not
      // substitute load (which can replay history), even on the same release.
      if (
        agentInfo?.name !== "Antigravity ACP Server" ||
        agentInfo.version !== "1.5.25" ||
        !agentCapabilities?.sessionCapabilities?.resume
      )
        throw new RestoreRejection("unsupported", "Antigravity requires qualified exact resume support")
    },
  })
}

function choices(option: SessionConfigOption | undefined) {
  if (option?.type !== "select") return []
  return option.options.flatMap((item) => ("options" in item ? item.options : [item]))
}

export async function connectAntigravity(...args: Parameters<typeof connect>) {
  const peer = await connect(...args)
  try {
    const resume = args[4]
    const option = peer.session.configOptions?.find((entry) => entry.category === "model")
    // agy publishes exact model/thinking-level combinations via the legacy model list.
    const published =
      "models" in peer.session && peer.session.models != null ? decodeModels(peer.session.models) : undefined
    const hasNative = option?.type === "select"
    // Prefer the current negotiated capability over a stale checkpoint flag; rebuild when capabilities change.
    const legacy = published !== undefined ? true : hasNative ? false : resume?.legacy === true
    if (resume && resume.legacy !== undefined && resume.legacy !== legacy)
      throw new Error("ACP agent model selection capabilities changed since checkpoint")
    const nativeModels = choices(option).map((model) => ({ id: model.value, name: model.name }))
    const models = published?.availableModels.map((model) => ({ id: model.modelId, name: model.name })) ?? nativeModels
    if (!resume && !models.length) throw new Error("ACP agent returned no selectable models")
    if (resume && !legacy && !hasNative) throw new Error("ACP restored session did not advertise a model selector")
    return {
      ...peer,
      models,
      legacy,
      select: async (id: string) => {
        if ((!resume || published) && !models.some((model) => model.id === id))
          throw new Error(`ACP agent does not offer model ${id}`)
        if (legacy) {
          await peer.extension("session/set_model", { modelId: id })
          return
        }
        if (option?.type !== "select") throw new Error("agy acp did not advertise a model selector")
        const selected = await peer.setConfig(option.id, id)
        const model = selected.configOptions.find((entry) => entry.id === option.id)
        if (model?.type !== "select" || model.currentValue !== id) throw new Error(`agy acp did not select model ${id}`)
      },
    }
  } catch (cause) {
    await peer.close()
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`ACP setup failed: ${detail}`, { cause })
  }
}
