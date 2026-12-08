import { HarnessPolicy } from "@opencode/schema/harness-policy"
import { Schema } from "effect"

export type FirstSendPolicy = Readonly<typeof HarnessPolicy.Type>

const valid = Schema.is(HarnessPolicy)

export function readFirstSendPolicy(value: unknown): FirstSendPolicy | undefined {
  // The terminal must show plain text, not hidden characters or extra lines.
  if (!valid(value) || /[\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(value.disclosure)) return
  return Object.freeze({ id: value.id, revision: value.revision, disclosure: value.disclosure })
}

export function sameFirstSendPolicy(left: FirstSendPolicy | undefined, right: FirstSendPolicy | undefined) {
  return (
    !!left &&
    !!right &&
    left.id === right.id &&
    left.revision === right.revision &&
    left.disclosure === right.disclosure
  )
}
