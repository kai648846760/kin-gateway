/**
 * Claude slot scheduling is account-agnostic. Credentials and live response
 * headers decide availability; no account package metadata is inspected.
 */

export function inferClaudeTier(vm = {}) {
  const hasToken = !!(vm.has_token || vm.has_access || vm.claude?.has_access)
  return hasToken ? { key: 'default', label: null } : { key: 'none', label: null }
}
