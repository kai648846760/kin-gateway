const LS_TOKEN = 'kin_console_token'
const LS_USER = 'kin_console_user'
const LS_BASE = 'kin_api_base'
const COOKIE = 'kin_panel_token'

export { LS_TOKEN, LS_USER, LS_BASE, COOKIE }

export function sameOriginPanel(host = location.hostname): boolean {
  return /^kin\.fkcodex\.com$/i.test(host || '')
}

export function apiBase(): string {
  const host = location.hostname || ''
  if (sameOriginPanel(host)) return ''
  const saved = (localStorage.getItem(LS_BASE) || '').replace(/\/$/, '')
  if (saved) return saved
  // No saved base: talk to the backend that served this page.
  return ''
}

/**
 * 客户端接入的网关地址：面板单独配了后端（登录页「API 地址」）就用它，否则就是
 * 打开这个面板的地址（当前 URL 的协议 + 主机 + 端口）。不用服务端配置的 base_url ——
 * 换了域名、经反向代理、从内网 IP 访问时它就不对了。
 */
export function gatewayOrigin(): string {
  return (apiBase() || location.origin).replace(/\/+$/, '')
}

export function setApiBase(base: string) {
  const trimmed = base.trim().replace(/\/$/, '')
  if (sameOriginPanel() || !trimmed) {
    localStorage.removeItem(LS_BASE)
    return
  }
  localStorage.setItem(LS_BASE, trimmed)
}

function clearClientCookie(name: string) {
  document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`
}

export function sessionToken(): string {
  return (localStorage.getItem(LS_TOKEN) || '').trim()
}

export function hasSession(): boolean {
  return Boolean(sessionToken())
}

type PanelSessionExpiredListener = () => void
const panelSessionExpiredListeners = new Set<PanelSessionExpiredListener>()
let panelSessionExpiredHandled = false

/** Register UI handler: toast + redirect after panel 401 (see panelFetch). */
export function onPanelSessionExpired(listener: PanelSessionExpiredListener) {
  panelSessionExpiredListeners.add(listener)
  return () => panelSessionExpiredListeners.delete(listener)
}

export function expirePanelSession() {
  if (panelSessionExpiredHandled) return
  panelSessionExpiredHandled = true
  clearSession()
  for (const listener of panelSessionExpiredListeners) listener()
}

export function setSession(token: string, user?: string) {
  clearClientCookie(COOKIE)
  clearClientCookie('kin_console_token')
  if (token) {
    panelSessionExpiredHandled = false
    localStorage.setItem(LS_TOKEN, token)
  } else localStorage.removeItem(LS_TOKEN)
  if (user) localStorage.setItem(LS_USER, user)
}

export function clearSession() {
  localStorage.removeItem(LS_TOKEN)
  localStorage.removeItem(LS_USER)
  clearClientCookie(COOKIE)
  clearClientCookie('kin_console_token')
}

export function storedUser(): string {
  return localStorage.getItem(LS_USER) || ''
}
