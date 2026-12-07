// Connect a GitHub account without a public callback: the person types a short code at github.com/login/device.
// Owners can paste the OAuth app's Client ID here. Data: GET /github/status, POST /github/device/start|poll,
// PUT /settings/github.
import { useState, useEffect, useCallback, useRef } from 'react'
import { toast } from 'sonner'
import { Copy, ExternalLink, LoaderCircle, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ErrorAlert, Github } from '@/components/shell/parts'
import api from '@/lib/api'
import { useAuth } from '@/lib/AuthContext'

export default function GithubConnect({ onConnected }) {
  const { can } = useAuth()
  const [status, setStatus] = useState(null)
  const [flow, setFlow] = useState(null) // { session, user_code, verification_uri, expires_in }
  const [clientId, setClientId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const timer = useRef(null)

  const load = useCallback(() => api.getGithubStatus().then(setStatus).catch(e => setError(e.message)), [])
  useEffect(() => { load(); return () => clearTimeout(timer.current) }, [load])

  // Ask GitHub whether the code was entered, at the pace GitHub asks for.
  const poll = useCallback((session, seconds) => {
    timer.current = setTimeout(async () => {
      try {
        const r = await api.pollGithubDevice(session)
        if (r.status === 'connected') { setFlow(null); toast.success(`GitHub connected as ${r.username}`); if (onConnected) onConnected(); load(); return }
        if (r.status === 'expired' || r.status === 'denied') { setFlow(null); setError(r.status === 'denied' ? 'You declined the request on GitHub.' : 'That code expired. Start again.'); return }
        poll(session, r.interval || seconds)
      } catch (e) { setFlow(null); setError(e.message) }
    }, (seconds || 5) * 1000 + 300)
  }, [load, onConnected])

  const start = async () => {
    setBusy(true); setError('')
    try { const f = await api.startGithubDevice(); setFlow(f); poll(f.session, f.interval) }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  const saveClientId = async () => {
    setBusy(true); setError('')
    try { await api.setGithubClientId(clientId.trim()); setClientId(''); toast.success('GitHub is set up'); load() }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  const copy = async (text) => { try { await navigator.clipboard.writeText(text); toast.success('Copied') } catch { toast.message(text) } }

  if (!status) return <ErrorAlert>{error}</ErrorAlert>

  return (
    <div className="grid w-full gap-3">
      <ErrorAlert>{error}</ErrorAlert>
      {flow ? (
        <div className="grid gap-3 rounded-lg border px-4 py-4">
          <p className="text-sm text-muted-foreground">Open GitHub and type this code:</p>
          <div className="flex flex-wrap items-center gap-3">
            <code className="rounded-md bg-muted px-4 py-2 font-mono text-2xl font-semibold tracking-widest">{flow.user_code}</code>
            <Button variant="outline" size="sm" onClick={() => copy(flow.user_code)}><Copy /> Copy</Button>
            <Button size="sm" asChild><a href={flow.verification_uri} target="_blank" rel="noreferrer"><ExternalLink /> Open GitHub</a></Button>
          </div>
          <p className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-3.5 animate-spin" /> Waiting for you to approve it on GitHub…</p>
        </div>
      ) : status.device_flow ? (
        <Button onClick={start} disabled={busy} className="w-fit"><Github /> {busy ? 'Starting…' : 'Connect GitHub'}</Button>
      ) : status.web_flow ? (
        <Button asChild className="w-fit"><a href={`${process.env.NEXT_PUBLIC_API_URL || ''}/auth/github`}><Github /> Connect GitHub</a></Button>
      ) : can('settings.manage') ? (
        <div className="grid gap-2 rounded-lg border border-dashed px-4 py-4 text-sm">
          <p className="font-medium">One-time setup (about a minute)</p>
          <ol className="grid list-decimal gap-1 pl-5 text-muted-foreground">
            <li>On GitHub: Settings, Developer settings, OAuth Apps, New OAuth App. Any name and URL.</li>
            <li>Open the app and tick <b>Enable Device Flow</b>.</li>
            <li>Paste its <b>Client ID</b> here.</li>
          </ol>
          <div className="flex flex-wrap gap-2">
            <Input className="max-w-xs font-mono" placeholder="Ov23li…" value={clientId} onChange={e => setClientId(e.target.value)} aria-label="GitHub OAuth Client ID" />
            <Button onClick={saveClientId} disabled={busy || !clientId.trim()}>Save</Button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">GitHub is not set up yet. Ask an owner to add the GitHub OAuth app's Client ID (Settings, GitHub).</p>
      )}
      {!status.webhook_ready && (
        <Alert>
          <TriangleAlert />
          <AlertTitle>Pushes will not deploy by themselves yet</AlertTitle>
          <AlertDescription>GitHub can only call this server on a public address. Connect a domain (Admin, Domain) and webhooks are registered automatically.</AlertDescription>
        </Alert>
      )}
    </div>
  )
}
