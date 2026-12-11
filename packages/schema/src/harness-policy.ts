import { Schema } from "effect"

export const REJECT_EFFECT_APPROVAL_MODE = "reject-effect-v1"

const identity = {
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
}

export const HarnessPolicyIdentity = Schema.Struct(identity).annotate({ identifier: "ExternalSession.PolicyIdentity" })
export const HarnessPolicy = Schema.Struct({
  ...identity,
  disclosure: Schema.String.check(
    Schema.isPattern(/\S/u),
    Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u),
    Schema.isMaxLength(512),
  ),
}).annotate({ identifier: "ExternalSession.HarnessPolicy" })
