const encoder = new TextEncoder()

// Do not sanitize a command into something different from what can execute.
export function validApprovalText(value: unknown, max: number, nonblank = false): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    (!nonblank || !!value.trim()) &&
    value.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) &&
    encoder.encode(value).length <= max
  )
}
