import { Effect } from "effect"
import { HttpEffect, HttpServerResponse } from "effect/http"

export const isExternalSendPath = (path: string) =>
  /^\/api\/experimental\/external-session\/(?:first-send|send)-/.test(path)

export const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
)
