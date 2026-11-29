import { afterEach, describe, expect, it, vi } from 'vitest'
import { gatewayOrigin, LS_BASE } from '@/lib/session'

function visit(href: string) {
  const url = new URL(href)
  vi.stubGlobal('location', {
    href: url.href,
    origin: url.origin,
    hostname: url.hostname,
  })
}

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
})

afterEach(() => {
  store.clear()
})

describe('客户端接入地址取当前访问的地址', () => {
  it('用打开面板的协议 + 主机 + 端口，不带面板路径', () => {
    visit('http://100.91.85.97:8787/cc/#/models')
    expect(gatewayOrigin()).toBe('http://100.91.85.97:8787')
    visit('https://api.example.com/cc/#/models')
    expect(gatewayOrigin()).toBe('https://api.example.com')
  })

  it('面板单独配了后端地址时用它', () => {
    visit('http://localhost:5173/#/models')
    store.set(LS_BASE, 'https://gw.example.com/')
    expect(gatewayOrigin()).toBe('https://gw.example.com')
  })
})
