export * as SubagentModel from "./subagent-model.js"

import { Effect, Option } from "effect"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { AcpBackend } from "./acp/backend.js"

export const explicitModelRequired =
  "ACP subagents require an explicit or agent-configured model (cannot inherit ACP from parent session)"

export const inheritanceGuard = Effect.gen(function* () {
  const backends = yield* Effect.serviceOption(AcpBackend.Service)
  const models = yield* Effect.serviceOption(Model.Service)
  const flags = yield* Effect.serviceOption(Flag.Service)
  return Effect.fnUntraced(function* (selected: Model.Ref | undefined, inherited: Model.Ref | undefined) {
    if (selected !== undefined || inherited === undefined || Option.isNone(backends)) return false
    const info = Option.isSome(models) ? yield* models.value.get(inherited.providerID, inherited.id) : undefined
    return yield* backends.value.has(inherited.providerID, flags, info?.package)
  })
})
