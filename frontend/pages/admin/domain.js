// Domain (owner only): the base domain apps get subdomains of, and the Cloudflare connection that serves them.
// Data: GET/PUT /settings/domain, POST/DELETE /settings/cloudflare, POST /settings/cloudflare/sync.
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import { Globe, RefreshCw, Unplug, CircleCheck, TriangleAlert } from 'lucide-react'
import AdminLayout from '@/components/shell/AppShell'
import { PageHeader, PageLoading, NoAccess, ErrorAlert, StatusBadge } from '@/components/shell/parts'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import api from '@/lib/api'
import { useAuth, useGuard } from '@/lib/AuthContext'
import { timeAgo } from '@/lib/utils'

export default function AdminDomainPage() {
  const { user, loading: authLoading } = useGuard()
  const { can, access } = useAuth()
  const allowed = can('settings.manage')
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [domain, setDomain] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [cleanup, setCleanup] = useState(false)

  const load = useCallback(() => {
    api.getDomainSettings().then(d => { setData(d); setDomain(v => v || d.base_domain || ''); setError('') }).catch(e => setError(e.message))
  }, [])
  useEffect(() => { load() }, [load])
  // While the tunnel is still connecting, check again every few seconds so the badge turns green by itself.
  const waiting = !!data && !!data.cloudflare && data.cloudflare.connected && !(data.cloudflare.node_tunnel && data.cloudflare.node_tunnel.status === 'running')
  useEffect(() => {
    if (!waiting) return undefined
    const id = setInterval(load, 3000)
    return () => clearInterval(id)
  }, [waiting, load])

  const run = async (name, fn, ok) => {
    setBusy(name); setError('')
    try { const r = await fn(); if (r && r.base_domain !== undefined) setData(r); toast.success(ok); if (name !== 'save') setToken('') }
    catch (e) { setError(e.message) } finally { setBusy('') }
  }

  if (authLoading || (user && !access) || (!data && !error)) return <AdminLayout title="Domain"><PageLoading /></AdminLayout>
  if (!allowed) return <AdminLayout title="Domain"><NoAccess title="Only owners can change the domain" /></AdminLayout>
  const cf = data?.cloudflare || {}
  const tunnel = cf.node_tunnel || {}

  return (
    <AdminLayout title="Domain">
      <PageHeader
        title="Domain"
        description="Give every app its own address, like my-app.yourdomain.com. Pushes to other branches get a preview address."
      />
      <ErrorAlert>{error}</ErrorAlert>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-3">
            {data?.base_domain || 'No domain yet'}
            {cf.connected ? <StatusBadge status={tunnel.status === 'running' ? 'running' : tunnel.status || 'unknown'}>Cloudflare {tunnel.status === 'running' ? 'connected' : tunnel.status}</StatusBadge>
              : data?.base_domain ? <StatusBadge status="pending">nginx on this server</StatusBadge> : null}
          </CardTitle>
          <CardDescription>
            {data?.example ? `Apps get addresses like ${data.example}.` : 'Until a domain is set, apps are reached on their port, or with a temporary public URL from the app page.'}
          </CardDescription>
        </CardHeader>
        {cf.connected && (
          <CardContent className="grid gap-3 text-sm">
            {cf.dashboard_url && <p>Dashboard: <a className="font-medium underline" href={cf.dashboard_url} target="_blank" rel="noreferrer">{cf.dashboard_url}</a></p>}
            {tunnel.error && <Alert variant="destructive"><TriangleAlert /><AlertTitle>The tunnel has a problem</AlertTitle><AlertDescription>{tunnel.error}</AlertDescription></Alert>}
            {cf.last_sync_error && <Alert variant="destructive"><TriangleAlert /><AlertTitle>The last route update failed</AlertTitle><AlertDescription>{cf.last_sync_error}</AlertDescription></Alert>}
            <p className="text-muted-foreground">
              {cf.hostnames?.length || 0} address{cf.hostnames?.length === 1 ? '' : 'es'} routed{cf.last_sync_at ? `, updated ${timeAgo(cf.last_sync_at)}` : ''}.
            </p>
            {cf.hostnames?.length > 0 && <ul className="grid gap-1 font-mono text-xs text-muted-foreground">{cf.hostnames.map(h => <li key={h}>{h}</li>)}</ul>}
          </CardContent>
        )}
        {cf.connected && (
          <CardFooter className="gap-2">
            <Button variant="outline" disabled={!!busy} onClick={() => run('sync', () => api.syncCloudflare(), 'Routes updated')}><RefreshCw /> Update routes now</Button>
            <Button variant="outline" disabled={!!busy} onClick={() => setConfirm(true)}><Unplug /> Disconnect</Button>
          </CardFooter>
        )}
      </Card>

      {!cf.connected && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Globe className="size-5" /> Connect Cloudflare</CardTitle>
            <CardDescription>
              The easiest way. One tunnel carries every app: no open ports, no certificates, and each new app gets its address automatically.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <ol className="grid list-decimal gap-1 pl-5 text-sm text-muted-foreground">
              <li>Buy your domain at Cloudflare (or add the one you have to Cloudflare).</li>
              <li>In Cloudflare, My Profile, API Tokens, create a token with <b>Account: Cloudflare Tunnel: Edit</b> and <b>Zone: DNS: Edit</b> for that domain.</li>
              <li>Paste the domain and the token here. Sentinel creates the tunnel and one wildcard DNS record, and never overwrites a record it did not create.</li>
            </ol>
            <div className="grid gap-1.5">
              <Label htmlFor="dom">Domain</Label>
              <Input id="dom" className="max-w-sm" placeholder="mycompany.com" value={domain} onChange={e => setDomain(e.target.value)} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="tok">Cloudflare API token</Label>
              <Input id="tok" className="max-w-md font-mono" type="password" autoComplete="off" placeholder="Stored encrypted, never shown again" value={token} onChange={e => setToken(e.target.value)} />
            </div>
          </CardContent>
          <CardFooter>
            <Button disabled={!!busy || !domain.trim() || token.trim().length < 20}
              onClick={() => run('connect', () => api.connectCloudflare(token.trim(), domain.trim()), 'Cloudflare connected')}>
              {busy === 'connect' ? 'Connecting…' : 'Connect Cloudflare'}
            </Button>
          </CardFooter>
        </Card>
      )}

      {!cf.connected && (
        <Card>
          <CardHeader>
            <CardTitle>Or use nginx on this server</CardTitle>
            <CardDescription>
              Point <code className="font-mono">*.{domain.trim() || 'yourdomain.com'}</code> at this server's public IP, keep ports 80 and 443 open, and install nginx and certbot. Sentinel writes the nginx config for each app.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data?.base_domain_from_env
              ? <Alert><CircleCheck /><AlertTitle>Set in the server's environment</AlertTitle><AlertDescription>BASE_DOMAIN is {data.base_domain}. Change it there.</AlertDescription></Alert>
              : <Input className="max-w-sm" placeholder="mycompany.com" value={domain} onChange={e => setDomain(e.target.value)} aria-label="Base domain" />}
          </CardContent>
          {!data?.base_domain_from_env && (
            <CardFooter>
              <Button variant="outline" disabled={!!busy || !domain.trim() || domain.trim() === (data?.base_domain || '')}
                onClick={() => run('save', () => api.setBaseDomain(domain.trim()), 'Domain saved')}>Save domain</Button>
            </CardFooter>
          )}
        </Card>
      )}

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Cloudflare?</AlertDialogTitle>
            <AlertDialogDescription>Apps stop being reachable by their address until you reconnect or set up nginx. Your apps keep running.</AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-center gap-2 text-sm"><Checkbox checked={cleanup} onCheckedChange={v => setCleanup(!!v)} /> Also delete the DNS record and tunnel Sentinel created</label>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => run('disconnect', () => api.disconnectCloudflare(cleanup), 'Cloudflare disconnected')}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AdminLayout>
  )
}
