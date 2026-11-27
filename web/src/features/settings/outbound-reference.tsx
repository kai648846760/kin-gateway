import { useQuery } from '@tanstack/react-query'
import { Compass } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { outboundProfileQueryOptions } from './queries'
import { PaneSection } from './scheduler-controls'

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className='grid gap-1 py-2 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-3'>
      <dt className='text-xs text-muted-foreground'>{label}</dt>
      <dd className='font-mono text-xs break-all'>{value}</dd>
    </div>
  )
}

/** 只读：原生槽位连接器的传输与会话边界。 */
export function OutboundReference() {
  const query = useQuery(outboundProfileQueryOptions())
  const profile = query.data?.profile

  return (
    <PaneSection
      icon={Compass}
      title='当前出站参照'
      desc='只读。每个槽位启动原生 Claude CLI，通过隔离的 stream-json 管道处理请求。'
      aside={profile ? <Badge>native CLI</Badge> : null}
    >
      {query.isError ? (
        <p role='alert' className='text-sm text-destructive'>
          读取失败：{query.error.message}
        </p>
      ) : !profile ? (
        <p className='text-sm text-muted-foreground'>读取中…</p>
      ) : (
        <dl className='divide-y'>
          <Row label='连接器' value={profile.connector} />
          <Row label='传输' value={profile.transport} />
          <Row label='输入格式' value={profile.input_format} />
          <Row label='输出格式' value={profile.output_format} />
          <Row label='凭证范围' value={profile.credentials} />
          <Row label='会话范围' value={profile.session} />
        </dl>
      )}
    </PaneSection>
  )
}
