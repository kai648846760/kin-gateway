import type { ViewId } from '@/config/nav'
import { DOCS_URL } from '@/config/repo'

export { hasPanelView } from '@/config/nav'

export type OnboardingStepId =
  | 'plan'
  | 'admin_password'
  | 'egress'
  | 'slot_account'
  | 'schedulable'
  | 'api_key'
  | 'first_request'

export type StepPanelTo =
  '/users' | '/proxies' | '/import' | '/vm' | '/keys' | '/logs' | '/plans'

export type StepMeta = {
  id: OnboardingStepId
  title: string
  description: string
  panelTo: StepPanelTo
  panelView: ViewId
  docsPath: string
}

export const STEP_META: Record<OnboardingStepId, StepMeta> = {
  plan: {
    id: 'plan',
    title: '查看我的套餐',
    description:
      '管理员分配给你的套餐，5 小时 / 7 天 / Fable 各剩多少、什么时候重置，都在套餐页。',
    panelTo: '/plans',
    panelView: 'plans',
    docsPath: 'guide/console/plans',
  },
  admin_password: {
    id: 'admin_password',
    title: '修改默认密码',
    description: '环境变量里的 123456 不能留到生产。到用户页给管理员换一条。',
    panelTo: '/users',
    panelView: 'users',
    docsPath: 'guide/console/users',
  },
  egress: {
    id: 'egress',
    title: '配置出口代理',
    description: '每个槽位要有独立出口才能上线，本机 px-local 也算一条。',
    panelTo: '/proxies',
    panelView: 'proxies',
    docsPath: 'guide/console/proxies',
  },
  slot_account: {
    id: 'slot_account',
    title: '导入槽位账号',
    description: '建槽并写入订阅凭证，官方客户端才有东西可跑。',
    panelTo: '/import',
    panelView: 'import',
    docsPath: 'guide/console/import',
  },
  schedulable: {
    id: 'schedulable',
    title: '上线可调度槽位',
    description: '有凭证的槽打开调度后，网关才会把请求派进去。',
    panelTo: '/vm',
    panelView: 'vm',
    docsPath: 'guide/slots',
  },
  api_key: {
    id: 'api_key',
    title: '签发 API 密钥',
    description: '给客户端一张 sk-vm- 密钥，不要把主控密钥写进环境变量。',
    panelTo: '/keys',
    panelView: 'keys',
    docsPath: 'guide/console/keys',
  },
  first_request: {
    id: 'first_request',
    title: '发出第一个请求',
    description: '打通 /v1 后，日志里出现一条 2xx 就算首配完成。',
    panelTo: '/logs',
    panelView: 'logs',
    docsPath: 'guide/api',
  },
}

/**
 * 租户（user）没有槽位：用管理员分配的套餐，签一张密钥（可选它消耗哪些套餐），
 * 接上客户端。同一步骤给租户的说明换成套餐口径。
 */
const TENANT_COPY: Partial<
  Record<OnboardingStepId, Pick<StepMeta, 'title' | 'description'>>
> = {
  api_key: {
    title: '签发 API 密钥',
    description:
      '生成一张 sk-vm- 密钥，可以选择它消耗哪些套餐；不选就按顺序使用你的全部套餐。',
  },
  first_request: {
    title: '发出第一个请求',
    description:
      '把网关地址和密钥填进 Claude Code 或 SDK，日志里出现一条 2xx 就完成了。',
  },
}

export function stepMetaFor(
  id: OnboardingStepId,
  role?: string | null,
  { planCount }: { planCount?: number } = {}
): StepMeta {
  const meta = STEP_META[id]
  if (role !== 'user') return meta
  if (id === 'plan' && planCount === 0) {
    return {
      ...meta,
      description:
        '管理员还没有给你分配套餐，目前不限额；分配后在套餐页查看剩余额度。',
    }
  }
  return { ...meta, ...TENANT_COPY[id] }
}

export function isOnboardingStepId(id: string): id is OnboardingStepId {
  return id in STEP_META
}

/** Docs site is rooted at /zh/; pass a path like `guide/clients`. */
export function docsHref(relativePath: string): string {
  if (!DOCS_URL) return ''
  const base = DOCS_URL.endsWith('/') ? DOCS_URL : `${DOCS_URL}/`
  return `${base}${relativePath.replace(/^\//, '')}`
}
