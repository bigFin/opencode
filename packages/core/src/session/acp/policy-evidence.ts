import { Option, Schema } from "effect"

const ModeID = Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(128))
const ConfigOption = Schema.Struct({ id: Schema.String, category: Schema.optional(Schema.NullOr(Schema.String)) })
const Resume = Schema.Struct({
  configOptions: Schema.Array(ConfigOption),
  modes: Schema.optional(Schema.NullOr(Schema.Struct({ currentModeId: ModeID }))),
})
const Choice = Schema.Struct({ value: ModeID })
const Selection = Schema.Struct({
  type: Schema.Literal("select"),
  currentValue: ModeID,
  options: Schema.Array(Schema.Union([Choice, Schema.Struct({ options: Schema.Array(Choice) })])),
})
const decodeResume = Schema.decodeUnknownOption(Resume)
const decodeSelection = Schema.decodeUnknownOption(Selection)
const decodePolicyUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    method: Schema.Literal("session/update"),
    params: Schema.Struct({
      update: Schema.Struct({
        sessionUpdate: Schema.Literals(["current_mode_update", "config_option_update"]),
      }),
    }),
  }),
)

export const isPolicyUpdate = (message: unknown) => Option.isSome(decodePolicyUpdate(message))

export type PolicyEvidence = { readonly mode: string }
export interface ResumePolicyGuard {
  readonly evidence: () => PolicyEvidence | undefined
  readonly arm: (allowed: () => boolean) => void
}

// Evidence belongs to the actual strict-resume transport object, not to a
// restore wrapper, config hint, notification, or arbitrary Peer lookalike.
export const resumePolicy = new WeakMap<object, ResumePolicyGuard>()

export function resumeMode(response: { readonly configOptions?: readonly unknown[] | null }) {
  const decoded = decodeResume(response)
  if (Option.isNone(decoded)) return
  const options = decoded.value.configOptions
  const modes = options.flatMap((option, index) => (option.category === "mode" ? [index] : []))
  if (modes.length !== 1) return
  const index = modes[0]!
  if (options.some((option, other) => other !== index && option.id === options[index]!.id)) return
  const selected = decodeSelection(response.configOptions?.[index])
  if (Option.isNone(selected)) return
  const mode = selected.value.currentValue
  const values = selected.value.options.flatMap((item) => ("options" in item ? item.options : [item]))
  if (values.filter((item) => item.value === mode).length !== 1) return
  if (decoded.value.modes && decoded.value.modes.currentModeId !== mode) return
  return Object.freeze({ mode })
}
