/** Client identity is never inspected by the native connector. */
export const BLOCKABLE_CLIENTS = Object.freeze([])

export function isBlockableClientId() {
  return false
}

export function blockedClientsFromRouting() {
  return []
}

export function detectBlockableClient() {
  return null
}

export function blockedClientFor() {
  return null
}

export function blockedClientError() {
  return null
}
