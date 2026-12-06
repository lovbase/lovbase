// The sign-in screen of a members-only app. Maintained by Lovbase and replaced on every build: do
// not edit this file. lovbase.ts mounts it by itself; the app's code only needs `useMember()`.
import { useState, useSyncExternalStore, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { currentMember, membersOnly, onMemberChange, signIn, type Member } from './lovbase'

/** The signed-in member, kept up to date; null in a public app and in the preview. */
export function useMember(): Member | null {
  return useSyncExternalStore(onMemberChange, currentMember, () => null)
}

const zh = typeof navigator !== 'undefined' && /^zh\b/i.test(navigator.language)
const text = zh
  ? { title: '登录', hint: '使用管理员给你的账号和密码登录。', user: '账号', pass: '密码', go: '登录', busy: '正在登录…' }
  : { title: 'Sign in', hint: 'Use the username and password you were given.', user: 'Username', pass: 'Password', go: 'Sign in', busy: 'Signing in…' }

function MemberGate() {
  const member = useMember()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (!membersOnly || member) return null

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await signIn(username.trim(), password)
      setPassword('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>{text.title}</CardTitle>
          <CardDescription>{text.hint}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="lovbase-username">{text.user}</Label>
              <Input id="lovbase-username" autoComplete="username" autoFocus required
                value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="lovbase-password">{text.pass}</Label>
              <Input id="lovbase-password" type="password" autoComplete="current-password" required
                value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <Button type="submit" disabled={busy}>{busy ? text.busy : text.go}</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}

let mounted = false
export function mountMemberGate() {
  if (mounted) return
  mounted = true
  const host = document.createElement('div')
  host.id = 'lovbase-member-gate'
  document.body.appendChild(host)
  createRoot(host).render(<MemberGate />)
}
