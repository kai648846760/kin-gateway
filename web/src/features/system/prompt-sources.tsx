import type { ReactNode } from 'react'
import { Info } from 'lucide-react'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

type Layer = { title: string; body: ReactNode }

const LAYERS: Layer[] = [
  {
    title: '官方 System prompt',
    body: '槽内 Claude Code CLI 自己生成，随 CLI 版本更新。网关不拼接、不改写。',
  },
  {
    title: '调用方的工具',
    body: (
      <>
        Claude Code 自带的工具全部关闭（
        <code className='font-mono text-xs'>--tools ""</code>
        ）。请求里的 <code className='font-mono text-xs'>tools</code>{' '}
        通过 MCP 交给它：模型调用时，这一轮以{' '}
        <code className='font-mono text-xs'>tool_use</code>{' '}
        返回客户端执行，客户端带着{' '}
        <code className='font-mono text-xs'>tool_result</code>{' '}
        的下一个请求接着同一轮继续。
      </>
    ),
  },
  {
    title: '客户端 system',
    body: (
      <>
        请求里的 <code className='font-mono text-xs'>system</code>{' '}
        文本块按顺序拼成一段，通过官方参数{' '}
        <code className='font-mono text-xs'>--append-system-prompt</code>{' '}
        追加在官方提示词之后；超过命令行长度上限时改走
        <code className='font-mono text-xs'>--append-system-prompt-file</code>
        。之后还会追加一段固定说明：工具跑在调用方自己的机器上，槽位里的工作目录和系统不是调用方的。
      </>
    ),
  },
  {
    title: '调用方的工作目录',
    body: (
      <>
        客户端自己声明的工作目录（Claude Code 的 <code className='font-mono text-xs'># Environment</code>{' '}
        报告或 <code className='font-mono text-xs'>&lt;cwd&gt;</code>{' '}
        标记）会写进上面那段说明；槽位里恰好有这个目录时，CLI 进程也在那里启动。调用方没声明时不写，也不会凭空造目录。
      </>
    ),
  },
  {
    title: '思考与推理强度',
    body: (
      <>
        <code className='font-mono text-xs'>thinking.type: disabled</code>{' '}
        对应 <code className='font-mono text-xs'>--thinking disabled</code>；
        <code className='font-mono text-xs'>output_config.effort</code>
        （或 <code className='font-mono text-xs'>budget_tokens</code>{' '}
        换算的档位）对应{' '}
        <code className='font-mono text-xs'>--effort</code>
        ，思考内容以摘要返回。同一会话中途换档位直接在原进程里切换，不重启、不丢缓存。
      </>
    ),
  },
  {
    title: '对话消息',
    body: (
      <>
        每个槽最多同时保留 4 个会话的 CLI 进程，标题、摘要这类旁路请求各占一个，不会打断主会话。换模型或换
        system 时该会话的进程会重启，并用{' '}
        <code className='font-mono text-xs'>--resume</code>{' '}
        接上历史。
      </>
    ),
  },
]

export function PromptSourcesCard() {
  return (
    <Card className='gap-4 py-4'>
      <CardHeader className='px-4'>
        <CardTitle className='text-base'>一次请求里的 system 从哪来</CardTitle>
        <CardDescription>
          现在每个槽都跑真正的官方 Claude Code，提示词由它自己负责。
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4 px-4'>
        <ol className='space-y-3'>
          {LAYERS.map((layer, index) => (
            <li key={layer.title} className='flex gap-3'>
              <span
                aria-hidden='true'
                className='mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-[11px] font-semibold text-primary'
              >
                {index + 1}
              </span>
              <div className='min-w-0 space-y-0.5'>
                <div className='text-sm font-medium'>{layer.title}</div>
                <p className='text-sm text-muted-foreground'>{layer.body}</p>
              </div>
            </li>
          ))}
        </ol>
        <div className='space-y-2 rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground'>
          <p className='flex gap-2'>
            <Info className='mt-0.5 size-3.5 shrink-0' aria-hidden />
            <span>
              旧的人设模板和出站预览已下线：那些内容不会再发出去，所以这里不再提供编辑。
            </span>
          </p>
          <p className='flex gap-2'>
            <Info className='mt-0.5 size-3.5 shrink-0' aria-hidden />
            <span>
              如果客户端本身就是 Claude Code，它自带的系统提示词也会当作客户端
              system 追加进来，相当于官方提示词带了两份。可以把它粘到右边测一下实际多出多少。同一会话里改 system
              会真的生效：CLI 的 system 快照已关掉，不会再用第一次请求的旧版本。
            </span>
          </p>
          <p className='flex gap-2'>
            <Info className='mt-0.5 size-3.5 shrink-0' aria-hidden />
            <span>
              运行时不加载槽里的设置、记忆、git 状态和 CLAUDE.md，官方提示词因此在各会话间保持一致，便于命中缓存。具体大小看右边的实时测量。
            </span>
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
