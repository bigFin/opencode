import type { Connect, launchAcpProcess as LaunchAcpProcess, ListAcpSessions } from "./connection.js"

// workerd cannot spawn local ACP processes, and the Antigravity plugin skips itself there.
export const connect: Connect = async () => {
  throw new Error("ACP connections are unavailable on the workerd runtime")
}

export const listAcpSessions: ListAcpSessions = async () => {
  throw new Error("ACP connections are unavailable on the workerd runtime")
}

export const launchAcpProcess: typeof LaunchAcpProcess = () => {
  throw new Error("ACP connections are unavailable on the workerd runtime")
}
