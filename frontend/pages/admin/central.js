// Central account: link this server to a Sentinel account and sign in with it.
// Data: GET /central/status, POST /central/link/start + /central/link/poll, DELETE /central, POST/DELETE /central/connect.
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import AdminLayout from '@/components/shell/AppShell'
import { PageHeader, PageLoading, ErrorAlert } from '@/components/shell/parts'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import api from '@/lib/api'
import { useAuth, useGuard } from '@/lib/AuthContext'

export default function AdminCentralPage() {
  const { user, loading: authLoading } = useGuard()
  const { can } = useAuth()
  const [st, setSt] = useState(null)
  const [error, setError] = useState('')
  const [central, setCentral] = useState('')
  const [code, setCode] = useState(null)

  const load = useCallback(() => { api.getCentralStatus().then(s => { setSt(s); setError('') }).catch(e => setError(e.message)) }, [])
  useEffect(() => { load() }, [load])
  useEffect(() => {
    if (!code) return undefined
    const timer = setInterval(async () => {
      try {
        const r = await api.pollCentralLink()
        if (r.state === 'linked') { setCode(null); toast.success('Linked'); load() }
        if (r.state === 'expired') { setCode(null); toast.error('The code expired') }
      } catch (e) { setError(e.message) }
    }, 3000)
    return () => clearInterval(timer)
  }, [code, load])

  if (authLoading || !user || !st) return <AdminLayout><PageLoading />{error && <ErrorAlert>{error}</ErrorAlert>}</AdminLayout>

  const start = async () => {
    try { setCode(await api.startCentralLink(central ? { central } : {})) } catch (e) { toast.error(e.message) }
  }
  const unlink = async () => { try { await api.unlinkCentral(); toast.success('Unlinked'); load() } catch (e) { toast.error(e.message) } }
  const connect = async () => { try { window.location.href = (await api.connectCentralAccount()).url } catch (e) { toast.error(e.message) } }
  const disconnect = async () => { try { await api.disconnectCentralAccount(); load() } catch (e) { toast.error(e.message) } }

  return (
    <AdminLayout>
      <PageHeader title="Central account" description="Sign in to this server with your Sentinel account, and see all your servers in one place. Local passwords keep working." />
      {error && <ErrorAlert>{error}</ErrorAlert>}
      <Card>
        <CardHeader><CardTitle>{st.linked ? `Linked as "${st.name}"` : 'Not linked'}</CardTitle>
          <CardDescription>{st.linked ? `${st.central_url} · ${st.connected_accounts} connected account(s)` : 'Link this server to a central account service.'}</CardDescription></CardHeader>
        <CardContent className="space-y-3">
          {!st.linked && can('settings.manage') && !code && (
            <div className="flex gap-2">
              <Input placeholder={st.central_url || 'https://account.example.com'} value={central} onChange={e => setCentral(e.target.value)} />
              <Button onClick={start}>Link this server</Button>
            </div>
          )}
          {code && <p>Open <a className="underline" href={code.verification_url} target="_blank" rel="noreferrer">{code.verification_url}</a> and confirm the code <b className="font-mono">{code.user_code}</b>. Waiting…</p>}
          {st.linked && (
            <div className="flex flex-wrap gap-2">
              {st.my_account
                ? <Button variant="outline" onClick={disconnect}>Disconnect {st.my_account.email}</Button>
                : <Button onClick={connect}>Connect my Sentinel account</Button>}
              {can('settings.manage') && <Button variant="outline" onClick={unlink}>Unlink this server</Button>}
            </div>
          )}
        </CardContent>
      </Card>
    </AdminLayout>
  )
}
