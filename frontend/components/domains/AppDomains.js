// Settings > Domains of one app: its automatic address and custom domains. A custom domain only starts working after
// its owner is proven with a DNS TXT record. Data: GET/POST/DELETE /apps/:app/domains, POST .../:domain/verify.
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import { Globe, Trash2, ShieldCheck, Copy } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Empty, ErrorAlert } from '@/components/shell/parts'
import api from '@/lib/api'
import { useAuth } from '@/lib/AuthContext'

function Record({ type, name, value }) {
  const copy = async () => { try { await navigator.clipboard.writeText(value); toast.success('Copied') } catch { toast.message(value) } }
  return (
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-2 rounded-md bg-muted/60 px-3 py-2 font-mono text-xs">
      <span className="font-semibold">{type}</span>
      <span className="min-w-0 break-all"><span className="text-muted-foreground">{name}</span>{' '}{value}</span>
      <Button variant="ghost" size="icon" className="size-7" onClick={copy} aria-label={`Copy ${name}`}><Copy /></Button>
    </div>
  )
}

export default function AppDomains({ repoName }) {
  const { can } = useAuth()
  const canEdit = can('app.manage', repoName)
  const [list, setList] = useState(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const load = useCallback(() => api.listCustomDomains(repoName).then(custom =>
    api.getApp(repoName).then(a => setList([...(a && a.domain ? [{ domain: a.domain, kind: 'automatic', verified: true }] : []), ...(Array.isArray(custom) ? custom : [])]))
  ).catch(e => { setList([]); setError(e.message) }), [repoName])
  useEffect(() => { load() }, [load])

  const act = async (key, fn, ok) => {
    setBusy(key); setError('')
    try { await fn(); if (ok) toast.success(ok); await load() } catch (e) { setError(e.message) } finally { setBusy('') }
  }

  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4">
        <CardTitle>Domains</CardTitle>
        <CardDescription>
          The automatic address comes from your base domain (Admin, Domain). Add your own domain too: publish the DNS record shown below to prove it is yours, then verify.
        </CardDescription>
      </CardHeader>
      {canEdit && (
        <form onSubmit={e => { e.preventDefault(); act('add', async () => { await api.addDomain(repoName, name.trim()); setName('') }, 'Domain added') }}
          className="flex flex-wrap gap-2 border-b px-6 pb-4">
          <Input className="min-w-0 flex-1 font-mono sm:max-w-sm" placeholder="shop.example.com" value={name} onChange={e => setName(e.target.value)} aria-label="Custom domain" />
          <Button type="submit" disabled={!!busy || !name.trim()}>{busy === 'add' ? 'Adding…' : 'Add domain'}</Button>
        </form>
      )}
      <ErrorAlert className="mx-6 mt-4">{error}</ErrorAlert>
      {list === null ? <CardContent className="py-6 text-sm text-muted-foreground">Loading…</CardContent>
        : list.length === 0 ? <Empty icon={Globe} title="No domain yet">Set a base domain in Admin, Domain, or add your own above.</Empty>
          : (
            <ul className="divide-y">
              {list.map(d => (
                <li key={d.domain} className="grid gap-3 px-6 py-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <code className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{d.domain}</code>
                    {d.kind === 'automatic' ? <Badge variant="info">automatic</Badge> : d.verified ? <Badge variant="success">verified</Badge> : <Badge variant="warning">waiting for DNS</Badge>}
                    {d.kind === 'custom' && !d.verified && canEdit && (
                      <Button size="sm" disabled={!!busy} onClick={() => act(`v:${d.domain}`, () => api.verifyDomain(repoName, d.domain), `${d.domain} verified`)}><ShieldCheck /> Verify</Button>
                    )}
                    {d.kind === 'custom' && canEdit && (
                      <Button variant="ghost" size="icon" className="size-8" disabled={!!busy} onClick={() => act(`r:${d.domain}`, () => api.removeDomain(repoName, d.domain), 'Domain removed')} aria-label={`Remove ${d.domain}`}><Trash2 /></Button>
                    )}
                  </div>
                  {d.kind === 'custom' && !d.verified && d.challenge && (
                    <div className="grid gap-2 text-xs text-muted-foreground">
                      <span>1. Publish this record at your DNS provider:</span>
                      <Record type={d.challenge.type} name={d.challenge.name} value={d.challenge.value} />
                      {d.points_to && (<><span>2. Point the domain at Sentinel:</span><Record type={d.points_to.type} name={d.domain} value={d.points_to.value} /></>)}
                      <span>3. Wait a minute, then press Verify. Nothing is routed until then.</span>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
    </Card>
  )
}
