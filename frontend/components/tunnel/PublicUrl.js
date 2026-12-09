// Free public URL for one app through a Cloudflare tunnel (quick or named token).
// Data: GET/POST /apps/:repo/tunnel. Permissions are enforced on the server (app.manage).
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import { Copy, ExternalLink, Globe, TriangleAlert, BookOpen, Power } from 'lucide-react'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ErrorAlert } from '@/components/shell/parts'
import api from '@/lib/api'
import { useAuth } from '@/lib/AuthContext'
import { formatDate } from '@/lib/utils'

const HOURS = [[1, '1 hour'], [4, '4 hours'], [24, '24 hours'], [72, '3 days'], [168, '7 days']]
const STATUS = {
  running: ['success', 'public'], starting: ['warning', 'starting'], restarting: ['warning', 'restarting'],
  error: ['danger', 'error'], stopped: ['secondary', 'off'],
}

function Guide({ repoName, serviceHint }) {
  return (
    <div className="grid gap-3 rounded-lg border bg-muted/40 p-4 text-sm">
      <div>
        <div className="font-medium">Why a named tunnel?</div>
        <p className="text-muted-foreground">
          Quick tunnels give a random <code className="font-mono">*.trycloudflare.com</code> link that changes on every restart. A named tunnel gives a permanent HTTPS
          domain (like <code className="font-mono">{repoName}.yourdomain.com</code>) that survives restarts and needs no open router ports. Sentinel stores the token encrypted.
        </p>
      </div>
      <div>
        <div className="font-medium">How to connect your domain</div>
        <ol className="mt-1 ml-4 grid list-decimal gap-1 text-muted-foreground">
          <li>Add your domain to a free Cloudflare account, then open Cloudflare Zero Trust (<code className="font-mono">one.dash.cloudflare.com</code>), Networks, Tunnels, Create a tunnel, Cloudflared.</li>
          <li>Copy only the long token after <code className="font-mono">--token</code> (starts with <code className="font-mono">eyJ</code>), paste it in step 1 and press Verify and connect.</li>
          <li>Back in Cloudflare press Next and add a Public Hostname pointing to <code className="font-mono">{serviceHint}</code> (type HTTP).</li>
          <li>Paste that <code className="font-mono">https://</code> address into Sentinel and press Save URL.</li>
        </ol>
      </div>
    </div>
  )
}

export default function PublicUrl({ repoName }) {
  const { can } = useAuth()
  const canSwitch = can('app.manage', repoName)
  const [s, setS] = useState(null)
  const [mode, setMode] = useState('quick')
  const [hours, setHours] = useState('24')
  const [token, setToken] = useState('')
  const [publicUrl, setPublicUrl] = useState('')
  const [editingUrl, setEditingUrl] = useState(false)
  const [showGuide, setShowGuide] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(() => api.getTunnel(repoName).then((data) => {
    setS(data)
    if (data?.mode) setMode(data.mode)
    if (data?.public_url) setPublicUrl(prev => prev || data.public_url)
  }).catch(e => setError(e.message)), [repoName])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    if (!s || !['starting', 'restarting'].includes(s.status)) return undefined
    const id = setInterval(load, 2000)
    return () => clearInterval(id)
  }, [s, load])

  const start = async () => {
    setBusy(true); setError('')
    try {
      const payload = mode === 'named'
        ? { enabled: true, mode: 'named', ...(token.trim() ? { token: token.trim() } : {}), ...(publicUrl.trim() ? { public_url: publicUrl.trim() } : {}) }
        : { enabled: true, mode: 'quick', hours: Number(hours) }
      setS(await api.setTunnel(repoName, payload))
      setToken('') // never keep the raw token in component state after saving
      setEditingUrl(false)
    } catch (e) { setError(e.message); load() } finally { setBusy(false) }
  }

  const saveUrl = async (e) => {
    e.preventDefault()
    if (!publicUrl.trim()) return
    setBusy(true); setError('')
    try { setS(await api.setTunnel(repoName, { update_url: true, public_url: publicUrl.trim() })); setEditingUrl(false); toast.success('Public URL saved') }
    catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  const stop = async (clearToken = false) => {
    setBusy(true); setError('')
    try {
      setS(await api.setTunnel(repoName, { enabled: false, clear_token: clearToken }))
      setEditingUrl(false)
      if (clearToken) { setToken(''); setPublicUrl(''); setMode('quick') }
    } catch (e) { setError(e.message); load() } finally { setBusy(false) }
  }

  const copy = async () => {
    if (!s?.url) return
    try { await navigator.clipboard.writeText(s.url); toast.success('Link copied') } catch { toast.error('Could not copy. Select the link and copy it.') }
  }

  if (!s) return <Card><CardContent>{error ? <ErrorAlert className="mb-0">{error}</ErrorAlert> : <span className="text-sm text-muted-foreground">Loading…</span>}</CardContent></Card>

  const [variant, label] = STATUS[s.status] || STATUS.stopped
  const on = s.status === 'running'
  const named = on && s.mode === 'named'
  const serviceHint = s.local_service_url || 'http://127.0.0.1:4000'
  const needsHostname = named && !s.url

  return (
    <Card>
      <CardHeader>
        <CardTitle>Public URL</CardTitle>
        <CardDescription>Share this app on the internet through a Cloudflare Tunnel: works behind NAT, no open ports, automatic HTTPS.</CardDescription>
        <CardAction><Badge variant={variant}>{named ? (s.url ? 'custom domain' : 'token verified') : label}</Badge></CardAction>
      </CardHeader>

      <CardContent className="grid gap-4">
        {!s.available ? (
          <Alert className="border-warning/30 bg-warning-soft text-warning">
            <TriangleAlert />
            <AlertTitle>cloudflared is not installed on this server</AlertTitle>
            <AlertDescription className="text-warning [overflow-wrap:anywhere]">{s.install_help}</AlertDescription>
          </Alert>
        ) : on ? (
          <div className="grid gap-3">
            {s.url && !editingUrl ? (
              <div className="flex flex-wrap gap-2">
                <div className="relative min-w-0 flex-1">
                  <Globe className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-success" />
                  <Input readOnly value={s.url} onFocus={e => e.target.select()} className="pl-8 font-mono" aria-label="Public URL" />
                </div>
                <Button variant="outline" onClick={copy}><Copy /> Copy</Button>
                <Button variant="outline" asChild><a href={s.url} target="_blank" rel="noopener noreferrer"><ExternalLink /> Open</a></Button>
                {named && canSwitch && <Button variant="ghost" onClick={() => { setPublicUrl(s.url || ''); setEditingUrl(true) }}>Edit URL</Button>}
              </div>
            ) : named && canSwitch ? (
              <form onSubmit={saveUrl} className="grid gap-2">
                <p className="text-sm text-success">The connector is verified and live. In Cloudflare, add a Public Hostname pointing to <code className="font-mono">{serviceHint}</code>, then save the address here:</p>
                <div className="flex flex-wrap gap-2">
                  <Input className="min-w-0 flex-1 font-mono" placeholder={`https://${repoName}.yourdomain.com`} value={publicUrl} onChange={e => setPublicUrl(e.target.value)} />
                  <Button type="submit" disabled={busy || !publicUrl.trim()}>{busy ? 'Saving…' : 'Save URL'}</Button>
                  {s.url && <Button type="button" variant="ghost" onClick={() => setEditingUrl(false)}>Cancel</Button>}
                </div>
              </form>
            ) : <p className="text-sm">Named Cloudflare tunnel connected.</p>}
            {s.url && s.reachable === false && (
              <p className="text-sm text-muted-foreground" role="status">
                The address was created but has not answered yet. A new address can take a minute to appear, so try it again shortly.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Connected since {formatDate(s.started_at)}
              {s.mode === 'named'
                ? ' · permanent: stays on across restarts until switched off'
                : ` · switches itself off ${formatDate(s.expires_at)}${s.via === 'nginx' ? ' · goes through nginx, so canary and blue-green weights apply' : ' · goes straight to the app’s port'}`}
            </p>
          </div>
        ) : (
          <p className={s.status === 'error' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
            {s.status === 'error' && s.error ? `Last attempt failed: ${s.error}`
              : s.status === 'starting' || s.status === 'restarting' ? 'Connecting to Cloudflare…'
                : s.stop_reason ? `Off: ${s.stop_reason}` : 'Off. Nobody outside your server can reach the app through a tunnel.'}
          </p>
        )}

        {s.available && !on && canSwitch && (
          <Tabs value={mode} onValueChange={setMode}>
            <TabsList>
              <TabsTrigger value="quick">Quick tunnel (no account)</TabsTrigger>
              <TabsTrigger value="named">Named tunnel (your domain)</TabsTrigger>
            </TabsList>
            <TabsContent value="quick" className="grid gap-3 pt-2">
              <div className="flex flex-wrap items-end gap-2">
                <div className="grid gap-2">
                  <Label>Switch off after</Label>
                  <Select value={hours} onValueChange={setHours}>
                    <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                    <SelectContent>{HOURS.map(([v, l]) => <SelectItem key={v} value={String(v)}>{l}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
                <Button onClick={start} disabled={busy}><Globe /> {busy ? 'Starting…' : 'Make public'}</Button>
              </div>
              <p className="text-xs text-warning">Temporary address. {s.note}</p>
            </TabsContent>
            <TabsContent value="named" className="grid gap-4 pt-2">
              <div className="grid gap-2">
                <Label htmlFor="tunnel-token">1. Cloudflare tunnel token {s.has_token && <span className="font-normal text-muted-foreground">(an encrypted token is saved)</span>}</Label>
                <Input id="tunnel-token" type="password" autoComplete="off" className="font-mono" value={token} onChange={e => setToken(e.target.value)}
                  placeholder={s.has_token ? 'Leave empty to reuse the saved token, or paste a new one' : 'Paste the eyJ… token from Cloudflare'} />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="tunnel-url">2. Public URL <span className="font-normal text-muted-foreground">(optional now, you can save it after verifying)</span></Label>
                <Input id="tunnel-url" className="font-mono" placeholder={`https://${repoName}.yourdomain.com`} value={publicUrl} onChange={e => setPublicUrl(e.target.value)} />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={start} disabled={busy || (!token.trim() && !s.has_token)}>{busy ? 'Verifying…' : 'Verify and connect'}</Button>
                {s.has_token && <Button variant="ghost" onClick={() => stop(true)} disabled={busy}>Forget saved token</Button>}
                <Button variant="ghost" onClick={() => setShowGuide(g => !g)}><BookOpen /> {showGuide ? 'Hide guide' : 'How to get a token'}</Button>
              </div>
            </TabsContent>
          </Tabs>
        )}

        {(showGuide || needsHostname || (mode === 'named' && !on && !s.has_token && canSwitch)) && s.available && <Guide repoName={repoName} serviceHint={serviceHint} />}
        <ErrorAlert className="mb-0">{error}</ErrorAlert>
      </CardContent>

      {s.available && (on || !canSwitch) && (
        <CardFooter className="gap-2 border-t">
          {canSwitch ? (
            <>
              <Button variant="destructive" onClick={() => stop(false)} disabled={busy}><Power /> {busy ? 'Stopping…' : 'Switch off'}</Button>
              {s.has_token && <Button variant="ghost" onClick={() => stop(true)} disabled={busy}>Disconnect and forget token</Button>}
            </>
          ) : <span className="text-xs text-muted-foreground">Only people who can manage this app can switch the public URL.</span>}
        </CardFooter>
      )}
    </Card>
  )
}
