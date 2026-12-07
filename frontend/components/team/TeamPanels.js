// Team model screens for one app: who may ship production (approvals), and members' forks.
// Data: /apps/:repo/protection, /requests, /sources (routes/team.js). The SERVER enforces every rule; these panels
// only hide what a role cannot use.
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import { Check, X, GitFork, ShieldCheck, Trash2 } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { StatusBadge, Empty, ErrorAlert } from '@/components/shell/parts'
import { timeAgo } from '@/lib/utils'
import api from '@/lib/api'
import { useAuth } from '@/lib/AuthContext'

// Requests waiting for an owner. Used as a banner on the Deployments tab and inside the Production panel.
// `version` is anything that changes when the deployment list does (the latest deployment id): the card reloads then.
export function PendingApprovals({ repoName, onChanged, showHistory = false, version }) {
  const { can } = useAuth()
  const canDecide = can('app.deploy.production', repoName)
  const [list, setList] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const load = useCallback(() => api.listRequests(repoName).then(l => setList(Array.isArray(l) ? l : [])).catch(e => { setList([]); setError(e.message) }), [repoName])
  useEffect(() => { load() }, [load, version])

  const decide = async (id, action) => {
    setBusy(id); setError('')
    try {
      if (action === 'approve') { await api.approveRequest(repoName, id); toast.success('Approved', { description: 'The deployment is starting.' }) }
      else { await api.rejectRequest(repoName, id); toast.success('Rejected') }
      await load(); if (onChanged) onChanged()
    } catch (e) { setError(e.message) } finally { setBusy('') }
  }

  const waiting = (list || []).filter(r => r.state === 'AWAITING_APPROVAL')
  const shown = showHistory ? (list || []) : waiting
  if (!showHistory && waiting.length === 0) return null
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="border-b pb-4">
        <CardTitle>{showHistory ? 'Production requests' : 'Waiting for approval'}</CardTitle>
        <CardDescription>
          {canDecide ? 'Approving runs the normal pipeline for production. Nothing has been built yet.' : 'An owner has to approve production deploys. You will see the result here.'}
        </CardDescription>
      </CardHeader>
      <ErrorAlert className="mx-6 mt-4">{error}</ErrorAlert>
      {list === null ? <CardContent className="py-6 text-sm text-muted-foreground">Loading…</CardContent>
        : shown.length === 0 ? <Empty icon={ShieldCheck} title="No requests yet">When a developer asks to ship production, it shows up here.</Empty>
          : (
            <ul className="divide-y">
              {shown.map(r => (
                <li key={r.deployment_id} className="flex flex-wrap items-center gap-3 px-6 py-3">
                  <div className="grid min-w-0 flex-1 gap-0.5">
                    <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                      <code className="font-mono">{r.branch}</code>
                      {r.commit_hash && r.commit_hash !== 'HEAD' && <code className="font-mono text-xs text-muted-foreground">{String(r.commit_hash).slice(0, 7)}</code>}
                      <StatusBadge status={r.state} />
                    </span>
                    <span className="text-xs text-muted-foreground">
                      Requested by {r.requested_by} {r.requested_at ? timeAgo(r.requested_at) : ''}
                      {r.decided_by ? ` · ${r.decision} by ${r.decided_by}` : ''}{r.reason ? ` · “${r.reason}”` : ''}
                    </span>
                  </div>
                  {canDecide && r.state === 'AWAITING_APPROVAL' && (
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => decide(r.deployment_id, 'approve')} disabled={busy === r.deployment_id}><Check /> Approve</Button>
                      <Button size="sm" variant="outline" onClick={() => decide(r.deployment_id, 'reject')} disabled={busy === r.deployment_id}><X /> Reject</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
    </Card>
  )
}

// Settings > Production: the approval switch, the production branch and the request history.
export function ProductionPanel({ repoName }) {
  const { can, mode } = useAuth()
  const canEdit = can('app.deploy.production', repoName)
  const [prot, setProt] = useState(null)
  const [branch, setBranch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const load = useCallback(() => api.getProtection(repoName).then(p => { setProt(p); setBranch(p.production_branch || '') }).catch(e => setError(e.message)), [repoName])
  useEffect(() => { load() }, [load])

  const save = async (data, ok) => {
    setBusy(true); setError('')
    try { const p = await api.setProtection(repoName, data); setProt(p); setBranch(p.production_branch || ''); toast.success(ok) }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Production</CardTitle>
          <CardDescription>
            {mode === 'team'
              ? 'Your team deploys previews from its own branches. Production is shipped by an owner.'
              : 'You are working solo, so every deploy goes straight through. Invite someone to turn on team rules.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5">
          <ErrorAlert>{error}</ErrorAlert>
          <label className="flex items-start gap-3">
            <Switch checked={!!prot?.require_approval} disabled={!canEdit || busy || !prot}
              onCheckedChange={v => save({ require_approval: v }, v ? 'Approval is required for production' : 'Pushes to production deploy at once')} aria-label="Require approval for production" />
            <span className="grid gap-0.5 text-sm">
              <span className="font-medium">Require approval for pushes to production</span>
              <span className="text-muted-foreground">A push to the production branch waits for an owner instead of deploying by itself.</span>
            </span>
          </label>
          <div className="grid gap-1.5">
            <label htmlFor="prodbranch" className="text-sm font-medium">Production branch</label>
            <div className="flex flex-wrap gap-2">
              <Input id="prodbranch" className="max-w-xs font-mono" placeholder="main or master" value={branch} disabled={!canEdit} onChange={e => setBranch(e.target.value)} />
              {canEdit && <Button variant="outline" disabled={busy || branch === (prot?.production_branch || '')} onClick={() => save({ production_branch: branch.trim() || null }, 'Production branch saved')}>Save</Button>}
            </div>
            <p className="text-xs text-muted-foreground">Every other branch becomes a preview with its own address. Leave empty for main or master.</p>
          </div>
        </CardContent>
      </Card>
      <PendingApprovals repoName={repoName} showHistory />
    </>
  )
}

// Settings > Forks: connect your own fork so its branches become previews (preview variables only, never production's).
export function ForksPanel({ repoName }) {
  const { can, user } = useAuth()
  const canProd = can('app.deploy.production', repoName)
  const [sources, setSources] = useState(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const load = useCallback(() => api.listSources(repoName).then(l => setSources(Array.isArray(l) ? l : [])).catch(e => { setSources([]); setError(e.message) }), [repoName])
  useEffect(() => { load() }, [load])

  const add = async (e) => {
    e.preventDefault()
    setBusy(true); setError('')
    try {
      const r = await api.addSource(repoName, name.trim())
      const hook = r && r.webhook
      toast.success('Fork connected', { description: hook && hook.registered ? 'The webhook is set up on your fork. Push a branch and it appears as a preview.' : (hook && hook.message) || 'Push to it and the branch appears as a preview.' })
      setName(''); load()
    }
    catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  const remove = async (id) => {
    try { await api.removeSource(repoName, id); toast.success('Fork disconnected'); load() } catch (e) { setError(e.message) }
  }

  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4">
        <CardTitle>Forks and branches</CardTitle>
        <CardDescription>
          Work from your own fork. Each pushed branch becomes a preview named after you, built with preview variables only: nothing from production reaches a fork.
        </CardDescription>
      </CardHeader>
      {can('app.manage', repoName) && (
        <form onSubmit={add} className="flex flex-wrap gap-2 border-b px-6 pb-4">
          <Input className="min-w-0 flex-1 font-mono sm:max-w-sm" placeholder="your-github-name/repo" value={name} onChange={e => setName(e.target.value)} aria-label="Your fork, as owner/repo" />
          <Button type="submit" disabled={busy || !/^[\w.-]+\/[\w.-]+$/.test(name.trim())}>{busy ? 'Connecting…' : 'Connect fork'}</Button>
        </form>
      )}
      <ErrorAlert className="mx-6 mt-4">{error}</ErrorAlert>
      {sources === null ? <CardContent className="py-6 text-sm text-muted-foreground">Loading…</CardContent>
        : sources.length === 0 ? <Empty icon={GitFork} title="No repositories connected yet">The app's own repository appears after its first push.</Empty>
          : (
            <ul className="divide-y">
              {sources.map(s => (
                <li key={s.id} className="flex items-center gap-3 px-6 py-3">
                  <code className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{s.full_name}</code>
                  <Badge variant={s.kind === 'upstream' ? 'info' : 'secondary'}>{s.kind === 'upstream' ? 'app repository' : `fork${s.added_by ? ` · ${s.added_by}` : ''}`}</Badge>
                  {s.kind === 'fork' && (canProd || s.user_id === user?.id) && (
                    <Button variant="ghost" size="icon" className="size-8" onClick={() => remove(s.id)} aria-label={`Disconnect ${s.full_name}`}><Trash2 /></Button>
                  )}
                </li>
              ))}
            </ul>
          )}
      <p className="border-t px-6 py-3 text-xs text-muted-foreground">
        In your fork on GitHub add a webhook to this server's /webhook with the same secret (push events), then push a branch.
      </p>
    </Card>
  )
}
