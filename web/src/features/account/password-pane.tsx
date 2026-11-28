import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

/** 修改自己的登录密码。其他已登录的会话会被踢下线，本会话保留。 */
export function PasswordPane() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')

  const change = useMutation({
    mutationFn: () => {
      if (!current) throw new Error('请输入当前密码')
      if (next.length < 8) throw new Error('新密码至少 8 位')
      if (next !== confirm) throw new Error('两次输入的新密码不一致')
      return api('/api/panel/me/password', {
        method: 'POST',
        body: JSON.stringify({ current_password: current, new_password: next }),
      })
    },
    onSuccess: () => {
      setCurrent('')
      setNext('')
      setConfirm('')
      toast.success('密码已修改，其他设备需要重新登录')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle className='flex items-center gap-2 text-base'>
          <KeyRound className='size-4' />
          登录密码
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className='grid gap-3 sm:max-w-sm'
          onSubmit={(e) => {
            e.preventDefault()
            change.mutate()
          }}
        >
          <div className='grid gap-1.5'>
            <Label htmlFor='pw-current'>当前密码</Label>
            <Input
              id='pw-current'
              type='password'
              autoComplete='current-password'
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </div>
          <div className='grid gap-1.5'>
            <Label htmlFor='pw-next'>新密码</Label>
            <Input
              id='pw-next'
              type='password'
              autoComplete='new-password'
              placeholder='至少 8 位'
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </div>
          <div className='grid gap-1.5'>
            <Label htmlFor='pw-confirm'>确认新密码</Label>
            <Input
              id='pw-confirm'
              type='password'
              autoComplete='new-password'
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>
          <div>
            <Button type='submit' disabled={change.isPending}>
              {change.isPending ? '提交中…' : '修改密码'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
