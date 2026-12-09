// One app. Five tabs: Overview, Deployments, Logs, Pre-flight and Settings (which has its own side menu).
// ?tab=<id> opens a tab and ?section=<id> a settings section (alert links and the Failure Playbook use them);
// the old one-tab-per-feature ids (env, versions, autopsies, …) still work. ?key= prefills Environment.
import { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  Rocket, ArrowRight, Undo2, Trash2, Siren, GitCommitHorizontal, KeyRound, Globe, MoreHorizontal, Link2,
  FileText, CircleX, LoaderCircle, ScanSearch,
} from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, PageLoading, StatusBadge, Empty, ErrorAlert, Github } from '@/components/shell/parts'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import PreflightReport from '@/components/preflight/PreflightReport'
import LogsTab from '@/components/autopsy/LogsTab'
import AlertSettings from '@/components/alerts/AlertSettings'
import QuarantineButton from '@/components/security/QuarantineButton'
import ChaosDrillButton from '@/components/chaos/ChaosDrillButton'
import AppAccess from '@/components/access/AppAccess'
import CanaryPanel from '@/components/deploy/CanaryPanel'
import PublicUrl from '@/components/tunnel/PublicUrl'
import { PendingApprovals, ProductionPanel, ForksPanel } from '@/components/team/TeamPanels'
import AppDomains from '@/components/domains/AppDomains'
import { cn } from '@/lib/cn'
import api from '@/lib/api'
import { useGuard, useAuth } from '@/lib/AuthContext'
import { formatDate, timeAgo } from '@/lib/utils'

const crumbs = [{ label: 'Apps', href: '/dashboard/apps' }]
const SPECIAL_SHA = ['HEAD', 'initial-import', 'rollback']
const IN_PROGRESS = ['PENDING', 'STARTED', 'CLONED', 'BUILT', 'DEPLOYED', 'VERIFYING', 'HEALTHY', 'ROLLBACK_STARTED', 'ROLLING_BACK']
const shortSha = (d) => { const s = d.commit_hash || d.commit || ''; return s && !SPECIAL_SHA.includes(s) ? s.slice(0, 7) : s }
const seconds = (d) => (d.created_at && d.updated_at ? Math.max(0, Math.round((new Date(d.updated_at) - new Date(d.created_at)) / 1000)) : null)
const depId = (d) => d.deployment_id || d.id
const depState = (d) => d.state || d.status || 'pending'
const depHref = (app, d) => `/dashboard/apps/${encodeURIComponent(app)}/deployments/${encodeURIComponent(depId(d))}`

// Old tab ids from before the tabs were merged, and where they live now.
const LEGACY = {
  versions: ['deployments'], strategy: ['settings', 'rollout'], public: ['settings', 'public'], autopsies: ['logs'],
  alerts: ['settings', 'alerts'], env: ['settings', 'env'], access: ['settings', 'access'], security: ['settings', 'danger'],
}

// Answers "are you sure?" for one action. confirm: { title, body, label, run } or null.
function Confirm({ confirm, onClose }) {
  return (
    <AlertDialog open={!!confirm} onOpenChange={o => { if (!o) onClose() }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{confirm?.title}</AlertDialogTitle>
          <AlertDialogDescription>{confirm?.body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => { confirm.run(); onClose() }}>{confirm?.label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function DeploymentsTable({ app, deployments, limit, canDeploy, onRollback, onCopyLink }) {
  const router = useRouter()
  const rows = limit ? deployments.slice(0, limit) : deployments
  if (rows.length === 0) return <Empty icon={Rocket} title="No deployments yet">Push to the branch, or press Deploy.</Empty>
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-6">Status</TableHead>
          <TableHead>Commit</TableHead>
          <TableHead className="hidden sm:table-cell">By</TableHead>
          <TableHead>When</TableHead>
          {!limit && <TableHead className="hidden text-right md:table-cell">Took</TableHead>}
          <TableHead className="w-12 pr-4"><span className="sr-only">Actions</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(d => {
          const id = depId(d); const st = depState(d); const s = seconds(d)
          const canRollBack = canDeploy && st === 'SUCCESS' && !d.active
          const imageGone = d.image_available === false
          return (
            <TableRow key={id} className="cursor-pointer" onClick={() => router.push(depHref(app, d))}>
              <TableCell className="pl-6">
                <div className="flex items-center gap-2"><StatusBadge status={st} />{d.active && <Badge variant="info">live</Badge>}</div>
                {d.failure_reason && <div className="mt-1 max-w-[16rem] truncate text-xs text-destructive" title={d.failure_reason}>{d.failure_reason}</div>}
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-1.5 font-mono text-xs"><GitCommitHorizontal className="size-3.5 text-muted-foreground" />{shortSha(d) || '—'}</div>
                <div className="text-xs text-muted-foreground">{d.branch || 'main'}{d.target_deployment_id ? ' · rollback' : ''}</div>
              </TableCell>
              <TableCell className="hidden text-muted-foreground sm:table-cell">{d.pusher || '—'}</TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground" title={d.created_at ? formatDate(d.created_at) : ''}>{d.created_at ? timeAgo(d.created_at) : '—'}</TableCell>
              {!limit && <TableCell className="hidden text-right text-muted-foreground tabular-nums md:table-cell">{s != null && !IN_PROGRESS.includes(st) ? `${s}s` : '—'}</TableCell>}
              <TableCell className="pr-4" onClick={e => e.stopPropagation()}>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="size-8" aria-label={`Actions for ${shortSha(d) || id}`}><MoreHorizontal /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    <DropdownMenuItem asChild><Link href={depHref(app, d)}><FileText /> Build log</Link></DropdownMenuItem>
                    {canRollBack && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem disabled={imageGone} onSelect={() => onRollback(d)}><Undo2 /> {imageGone ? 'Image removed: cannot roll back' : 'Roll back to this version'}</DropdownMenuItem>
                        <DropdownMenuItem disabled={imageGone} onSelect={() => onCopyLink(d)}><Link2 /> Copy one-click rollback link</DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function Incidents({ repoName, list, canCheck, onReload }) {
  const [checking, setChecking] = useState(false)
  // Asks the server to inspect the container right now instead of waiting for the crash monitor.
  const check = async () => {
    setChecking(true)
    try {
      const res = await api.post(`/apps/${encodeURIComponent(repoName)}/crashes`, {})
      if (res && res.id) { toast.error(`Crash found: ${String(res.reason).replace('_', ' ')}`, { description: 'An autopsy was recorded.' }); onReload() }
      else toast.success('The container is healthy', { description: 'No crash found.' })
    } catch (e) { toast.error(e.message) } finally { setChecking(false) }
  }
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="border-b pb-4">
        <CardTitle>Crashes{list && list.length ? ` (${list.length})` : ''}</CardTitle>
        <CardDescription>When the app crashes, Sentinel records the logs, the code change and a likely fix, and how it recovered.</CardDescription>
        {canCheck && <CardAction><Button variant="outline" size="sm" onClick={check} disabled={checking}>{checking ? <><LoaderCircle className="animate-spin" /> Checking…</> : <><ScanSearch /> Check container now</>}</Button></CardAction>}
      </CardHeader>
      {list === null ? <CardContent className="py-6 text-sm text-muted-foreground">Loading…</CardContent>
        : list.length === 0 ? <Empty icon={Siren} title="No crashes recorded">Out of memory, restart loops, bad exits and failed health checks show up here automatically.</Empty>
          : (
            <ul className="divide-y">
              {list.map(a => {
                const fixes = Array.isArray(a.suggestions) ? a.suggestions.length : 0
                return (
                  <li key={a.id}>
                    <Link href={`/dashboard/apps/${encodeURIComponent(repoName)}/autopsy?id=${encodeURIComponent(a.id)}`} className="flex items-center gap-3 px-6 py-3.5 hover:bg-muted/60">
                      <div className="grid min-w-0 flex-1 gap-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="danger">{String(a.reason).replace('_', ' ')}</Badge>
                          {a.exit_code != null && <Badge variant="secondary" className="font-mono">exit {a.exit_code}</Badge>}
                          {a.oom_killed && <Badge variant="danger">out of memory</Badge>}
                          {a.drill && <Badge variant="info">drill</Badge>}
                          <Badge variant={a.rollback_status === 'success' ? 'success' : a.rollback_status === 'failed' ? 'danger' : 'secondary'}>{a.rollback_status === 'success' ? 'recovered' : `rollback: ${a.rollback_status}`}</Badge>
                          {fixes > 0 && <Badge variant="warning">{fixes} likely fix{fixes > 1 ? 'es' : ''}</Badge>}
                        </div>
                        <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                          <span>{a.detected_at ? formatDate(a.detected_at) : ''}</span>
                          {a.rolled_back_to && <span>restored <code className="font-mono">{a.rolled_back_to}</code></span>}
                        </div>
                      </div>
                      <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
    </Card>
  )
}

const SCOPE_LABEL = { production: 'production only', preview: 'previews and forks only', all: 'production and previews' }

function EnvSection({ repoName, canWrite, initialKey, onConfirm }) {
  const { can, mode } = useAuth()
  // In a team a developer can only set preview variables; owners choose where a variable is used.
  const canProd = can('app.deploy.production', repoName)
  const scopeChoices = mode === 'team' && !canProd ? ['preview'] : ['production', 'preview', 'all']
  const [scope, setScope] = useState('')
  const effectiveScope = scopeChoices.includes(scope) ? scope : (mode === 'team' ? (canProd ? 'production' : 'preview') : 'all')
  const [vars, setVars] = useState(null)
  const [key, setKey] = useState(initialKey || '')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const load = useCallback(() => api.listEnvVars(repoName).then(l => setVars(Array.isArray(l) ? l : [])).catch(e => { setVars([]); setError(e.message) }), [repoName])
  useEffect(() => { load() }, [load])
  useEffect(() => { if (initialKey) setKey(initialKey) }, [initialKey])

  const save = async (e) => {
    e.preventDefault()
    if (!key.trim()) return
    setBusy(true); setError('')
    try { await api.setEnvVar(repoName, key.trim(), value, effectiveScope); toast.success(`${key.trim()} saved`, { description: `Used by ${SCOPE_LABEL[effectiveScope]}, from the next deploy.` }); setKey(''); setValue(''); load() }
    catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  const remove = (k) => onConfirm({
    title: `Delete ${k}?`, body: 'The app keeps its current value until the next deploy.', label: 'Delete',
    run: async () => { try { await api.deleteEnvVar(repoName, k); toast.success(`${k} deleted`); load() } catch (e) { setError(e.message) } },
  })

  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4">
        <CardTitle>Environment variables</CardTitle>
        <CardDescription>Stored encrypted and never shown again after saving. Changes apply on the next deploy.</CardDescription>
      </CardHeader>
      {canWrite && (
        <form onSubmit={save} className="flex flex-wrap gap-2 border-b px-6 pb-4">
          <Input className="w-full font-mono sm:w-52" placeholder="KEY_NAME" value={key} onChange={e => setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} aria-label="Variable name" />
          <Input className="min-w-0 flex-1 font-mono" type="password" placeholder="Value" value={value} onChange={e => setValue(e.target.value)} aria-label="Variable value" autoComplete="off" />
          <select aria-label="Where this variable is used" value={effectiveScope} onChange={e => setScope(e.target.value)}
            className="h-9 rounded-md border border-input bg-transparent px-2 text-sm">
            {scopeChoices.map(s => <option key={s} value={s}>{SCOPE_LABEL[s]}</option>)}
          </select>
          <Button type="submit" disabled={busy || !key.trim()}>{busy ? 'Saving…' : 'Add'}</Button>
        </form>
      )}
      <ErrorAlert className="mx-6 mt-4">{error}</ErrorAlert>
      {vars === null ? <CardContent className="py-6 text-sm text-muted-foreground">Loading…</CardContent>
        : vars.length === 0 ? <Empty icon={KeyRound} title="No variables yet">Add things like DATABASE_URL or API keys here instead of committing them.</Empty>
          : (
            <ul className="divide-y">
              {vars.map(v => (
                <li key={v.key} className="flex items-center gap-3 px-6 py-3">
                  <code className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{v.key}</code>
                  <Badge variant="secondary" className="hidden sm:inline-flex">{SCOPE_LABEL[v.scope] || SCOPE_LABEL.all}</Badge>
                  <code className="font-mono text-xs text-muted-foreground">{v.value || '••••••••'}</code>
                  {canWrite && <Button variant="ghost" size="icon" className="size-8" onClick={() => remove(v.key)} aria-label={`Delete ${v.key}`}><Trash2 /></Button>}
                </li>
              ))}
            </ul>
          )}
    </Card>
  )
}

function Stat({ label, value, note, mono }) {
  return (
    <Card className="gap-1.5 py-4">
      <CardHeader className="px-5">
        <CardDescription>{label}</CardDescription>
        <CardTitle className={cn('truncate text-xl font-semibold', mono ? 'font-mono' : 'font-display')}>{value}</CardTitle>
      </CardHeader>
      {note && <CardContent className="truncate px-5 text-xs text-muted-foreground">{note}</CardContent>}
    </Card>
  )
}

function Detail({ label, children }) {
  return (
    <div className="grid gap-1 py-2.5 sm:grid-cols-[8rem_1fr]">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  )
}

export default function AppDetailPage() {
  useGuard()
  const { can, access, refreshAccess } = useAuth() // what this person's role allows (the server enforces it as well)
  const router = useRouter()
  const name = typeof router.query.name === 'string' ? router.query.name : ''
  const [app, setApp] = useState(undefined)
  const [deployments, setDeployments] = useState([])
  const [domains, setDomains] = useState([])
  const [crashes, setCrashes] = useState(null)
  const [confirm, setConfirm] = useState(null)

  // The open tab and settings section live in the URL, so links and the back button work.
  const rawTab = typeof router.query.tab === 'string' ? router.query.tab : 'overview'
  const [tab, legacySection] = LEGACY[rawTab] || [rawTab]
  const section = (typeof router.query.section === 'string' && router.query.section) || legacySection || ''
  const go = (t, s) => {
    const query = { ...router.query, tab: t }
    if (s) query.section = s; else delete query.section
    router.replace({ pathname: router.pathname, query }, undefined, { shallow: true, scroll: false })
  }

  // Deployments, with whether each one's image still exists (from the versions list) so rollback can say so up front.
  const loadDeployments = useCallback(() => Promise.all([
    api.listAppDeployments(name).catch(() => null),
    api.getVersions(name).catch(() => []),
  ]).then(([d, v]) => {
    if (!Array.isArray(d)) return
    const gone = new Set((Array.isArray(v) ? v : []).filter(x => x.image_available === false).map(x => x.deployment_id))
    setDeployments(d.map(x => (gone.has(depId(x)) ? { ...x, image_available: false } : x)))
  }), [name])

  const loadCrashes = useCallback(() => api.listAutopsies(name).then(l => setCrashes(Array.isArray(l) ? l : [])).catch(() => setCrashes([])), [name])

  useEffect(() => {
    if (!name) return
    Promise.all([api.getApp(name).catch(() => null), api.listCustomDomains(name).catch(() => [])])
      .then(([a, doms]) => { setApp(a); if (Array.isArray(doms)) setDomains(doms) })
    loadCrashes()
    loadDeployments()
  }, [name, loadDeployments, loadCrashes])

  // The permissions list is loaded at sign-in. If this app loaded but is not in it (it was just created, or someone
  // just gave access), reload the list once instead of showing a read-only page until the next refresh.
  const reloadedAccessFor = useRef('')
  useEffect(() => {
    if (!app || !access || !name) return
    if (access.apps && access.apps[name]) return
    if (reloadedAccessFor.current === name) return
    reloadedAccessFor.current = name
    refreshAccess()
  }, [app, access, name, refreshAccess])

  // While a deploy is running, refresh every few seconds so the page follows it.
  const latest = deployments[0]
  const deploying = !!latest && IN_PROGRESS.includes(depState(latest))
  useEffect(() => {
    if (!deploying) return undefined
    const id = setInterval(loadDeployments, 4000)
    return () => clearInterval(id)
  }, [deploying, loadDeployments])

  if (!name || app === undefined) return <AppShell title={name || 'App'} crumbs={crumbs}><PageLoading /></AppShell>
  if (!app) {
    return (
      <AppShell title="Not found" crumbs={crumbs}>
        <Card><Empty title="App not found">It does not exist, or you do not have access to it.</Empty></Card>
      </AppShell>
    )
  }

  const appName = app.name || app.app_name || app.repo_name || name
  const canDeploy = can('app.deploy', name)
  const live = deployments.find(d => d.active)
  const failed = latest && depState(latest) === 'FAILED'
  const containerHealth = app.container_state?.health || (app.status === 'crashing' || app.status === 'down' ? app.status : null)
  const status = deploying ? 'deploying' : (containerHealth === 'crashing' || containerHealth === 'down') ? containerHealth : live ? (failed ? 'degraded' : 'running') : failed ? 'failed' : 'not deployed'
  const allDomains = [...(app.domain ? [{ domain: app.domain, verified: true, primary: true }] : []), ...domains.map(d => (typeof d === 'string' ? { domain: d } : d))]
  const recentCrashes = (crashes || []).filter(c => !c.drill && c.detected_at && Date.now() - new Date(c.detected_at) < 7 * 86400000)

  const deploy = async () => {
    try {
      const r = await api.triggerDeploy(name, { branch: app.branch || 'main' })
      // A developer asking for production only creates a request: an owner approves it.
      if (r && r.state === 'AWAITING_APPROVAL') toast.success('Request sent', { description: 'An owner has to approve this production deploy.' })
      else toast.success('Deployment started')
      loadDeployments()
    } catch (e) { toast.error(e.message) }
  }
  const rollback = (d) => setConfirm({
    title: `Roll back to ${shortSha(d) || depId(d)}?`,
    body: 'The version that is live now will be replaced by this one.',
    label: 'Roll back',
    run: async () => { try { await api.rollbackToDeployment(name, depId(d)); toast.success('Rollback started'); setTimeout(loadDeployments, 3000) } catch (e) { toast.error(e.message) } },
  })
  const copyLink = async (d) => {
    try {
      const { path, expires_at } = await api.createRollbackToken(name, depId(d))
      const url = `${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH || ''}${path}`
      try { await navigator.clipboard.writeText(url); toast.success('Rollback link copied', { description: `Anyone with it can roll back until ${formatDate(expires_at)}.` }) }
      catch { toast.message('Copy this rollback link', { description: url, duration: 20000 }) }
    } catch (e) { toast.error(e.message) }
  }

  // Settings sections follow what this person's role allows on this app (the server enforces it too).
  const sections = [
    can('app.env.read', name) && ['env', 'Environment', 'Secrets and config'],
    ['rollout', 'Deploy strategy', 'Standard, canary or blue-green'],
    ['domains', 'Domains', 'Addresses and your own domain'],
    ['public', 'Public URL', 'Share it on the internet'],
    ['alerts', 'Alerts', 'Who hears about crashes'],
    ['production', 'Production', 'Who ships to production'],
    can('app.manage', name) && ['forks', 'Forks', 'Your fork, your branch'],
    can('members.manage') && ['access', 'Access', 'Who can see or change it'],
    can('app.admin', name) && ['danger', 'Danger zone', 'Quarantine and recovery drills'],
  ].filter(Boolean)
  const currentSection = sections.some(([id]) => id === section) ? section : sections[0][0]
  const tabs = [['overview', 'Overview'], ['deployments', 'Deployments'], ['logs', 'Logs'], ['preflight', 'Pre-flight'], ['settings', 'Settings']]
  const current = tabs.some(([id]) => id === tab) ? tab : 'overview'

  return (
    <AppShell title={appName} crumbs={crumbs}>
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-3">{appName} <StatusBadge status={status} /></span>}
        description={app.repo_url
          ? <a href={app.repo_url} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-1.5 hover:text-foreground hover:underline"><Github className="size-3.5 shrink-0" /><span className="truncate">{app.repo_url.replace(/^https?:\/\/(www\.)?github\.com\//, '')}</span></a>
          : app.description}
        actions={canDeploy ? <Button onClick={deploy} disabled={deploying}>{deploying ? <><LoaderCircle className="animate-spin" /> Deploying…</> : <><Rocket /> Deploy</>}</Button> : null}
      />

      <Tabs value={current} onValueChange={v => go(v)}>
        <div className="-mx-4 mb-5 overflow-x-auto px-4 md:mx-0 md:px-0">
          <TabsList className="w-max">
            {tabs.map(([id, label]) => (
              <TabsTrigger key={id} value={id} className="px-3">
                {label}
                {id === 'logs' && recentCrashes.length > 0 && <Badge variant="danger" className="ml-1 px-1.5 py-0 text-[10px]">{recentCrashes.length}</Badge>}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="overview" className="grid gap-6">
          <PendingApprovals repoName={name} onChanged={loadDeployments} version={latest && depId(latest)} />
          {deploying && (
            <Alert className="border-warning/30 bg-warning-soft">
              <LoaderCircle className="animate-spin text-warning" />
              <AlertTitle>Deploying {shortSha(latest) || 'a new version'}</AlertTitle>
              <AlertDescription>
                <span>Started {timeAgo(latest.created_at)}. {live ? 'The current version keeps serving until the new one is healthy.' : ''}</span>
                <Link href={depHref(name, latest)} className="font-medium text-foreground underline-offset-4 hover:underline">Watch the build log</Link>
              </AlertDescription>
            </Alert>
          )}
          {!deploying && failed && (
            <Alert variant="destructive" className="border-destructive/30 bg-destructive/5">
              <CircleX />
              <AlertTitle>The last deploy failed{live ? ': the previous version is still serving' : ''}</AlertTitle>
              <AlertDescription>
                {latest.failure_reason && <span className="[overflow-wrap:anywhere]">{latest.failure_reason}</span>}
                <span className="mt-1 flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" asChild><Link href={depHref(name, latest)}><FileText /> See the build log</Link></Button>
                  <Button size="sm" variant="ghost" onClick={() => go('preflight')}><ScanSearch /> Pre-flight report</Button>
                </span>
              </AlertDescription>
            </Alert>
          )}

          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <Stat label="Live version" mono value={live ? shortSha(live) || '—' : '—'} note={live?.created_at ? `Deployed ${timeAgo(live.created_at)}` : 'Nothing live yet'} />
            <Stat label="Last deploy" value={latest ? <StatusBadge status={depState(latest)} /> : '—'} note={latest?.created_at ? `${timeAgo(latest.created_at)} by ${latest.pusher || 'someone'}` : 'Never deployed'} />
            <Stat label="Crashes, 7 days" value={crashes === null ? '—' : recentCrashes.length} note={recentCrashes.length ? 'See the Logs tab' : 'None, all good'} />
            <Stat label="Address" value={allDomains[0]?.domain || (app.host_port ? `Port ${app.host_port}` : '—')} note={allDomains.length > 1 ? `and ${allDomains.length - 1} more domain(s)` : allDomains.length ? `Port ${app.host_port || '—'}` : 'No domain yet'} />
          </div>

          <div className="grid gap-6 lg:grid-cols-5">
            <Card className="gap-0 pb-0 lg:col-span-3">
              <CardHeader className="border-b pb-4">
                <CardTitle>Recent deployments</CardTitle>
                <CardDescription>Click one to see its build log.</CardDescription>
                {deployments.length > 0 && <CardAction><Button variant="ghost" size="sm" onClick={() => go('deployments')}>All {deployments.length} <ArrowRight /></Button></CardAction>}
              </CardHeader>
              <DeploymentsTable app={name} deployments={deployments} limit={5} canDeploy={canDeploy} onRollback={rollback} onCopyLink={copyLink} />
            </Card>
            <Card className="lg:col-span-2">
              <CardHeader>
                <CardTitle>Details</CardTitle>
                {can('app.manage', name) && <CardAction><Button variant="ghost" size="sm" onClick={() => go('settings')}>Settings <ArrowRight /></Button></CardAction>}
              </CardHeader>
              <CardContent>
                <dl className="divide-y">
                  <Detail label="Branch"><code className="font-mono text-xs">{app.branch || 'main'}</code></Detail>
                  <Detail label="Port">{app.host_port || '—'}{app.container_port ? <span className="text-muted-foreground"> → {app.container_port} inside</span> : null}</Detail>
                  <Detail label="Health check"><code className="font-mono text-xs">{app.health_path || '—'}</code></Detail>
                  <Detail label="Domains">
                    {allDomains.length === 0 ? <span className="text-muted-foreground">None</span> : (
                      <span className="grid gap-1.5">
                        {allDomains.map(d => (
                          <span key={d.domain} className="flex flex-wrap items-center gap-2">
                            <a href={`${d.primary && app.ssl ? 'https' : 'http'}://${d.domain}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 hover:underline">
                              <Globe className="size-3.5 text-muted-foreground" /> {d.domain}
                            </a>
                            {d.primary ? <Badge variant={app.ssl ? 'success' : 'warning'}>{app.ssl ? 'https' : 'http'}</Badge>
                              : <Badge variant={d.verified ? 'success' : 'warning'}>{d.verified ? 'verified' : 'pending'}</Badge>}
                          </span>
                        ))}
                      </span>
                    )}
                  </Detail>
                  <Detail label="Created">{app.registered_at ? formatDate(app.registered_at) : '—'}</Detail>
                </dl>
                {!canDeploy && <p className="mt-3 text-xs text-muted-foreground">You can look at this app but not change it.</p>}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="deployments" className="grid gap-6">
          <PendingApprovals repoName={name} onChanged={loadDeployments} version={latest && depId(latest)} />
          <CanaryPanel repoName={name} part="rollouts" />
          <Card className="gap-0 pb-0">
            <CardHeader className="border-b pb-4">
              <CardTitle>All deployments</CardTitle>
              <CardDescription>Newest first. Use the <MoreHorizontal className="inline size-3.5" /> menu to roll back to an earlier version.</CardDescription>
            </CardHeader>
            <DeploymentsTable app={name} deployments={deployments} canDeploy={canDeploy} onRollback={rollback} onCopyLink={copyLink} />
          </Card>
        </TabsContent>

        <TabsContent value="logs" className="grid gap-6">
          <LogsTab repoName={name} />
          <Incidents repoName={name} list={crashes} canCheck={can('app.admin', name)} onReload={loadCrashes} />
        </TabsContent>

        <TabsContent value="preflight">
          <PreflightReport repoName={name} deploymentId={latest && depId(latest)} onAddVariable={() => go('settings', 'env')} />
        </TabsContent>

        <TabsContent value="settings">
          <div className="grid gap-6 md:grid-cols-[13rem_minmax(0,1fr)]">
            <nav aria-label="Settings" className="-mx-4 flex gap-1 overflow-x-auto px-4 md:sticky md:top-20 md:mx-0 md:flex-col md:self-start md:px-0">
              {sections.map(([id, label, hint]) => (
                <Button key={id} variant="ghost" onClick={() => go('settings', id)} aria-current={currentSection === id ? 'page' : undefined}
                  className={cn('h-auto shrink-0 justify-start px-3 py-2 text-left md:w-full',
                    currentSection === id ? 'bg-card text-foreground shadow-xs ring-1 ring-border' : 'text-muted-foreground',
                    id === 'danger' && currentSection !== id && 'text-destructive/80')}>
                  <span className="grid">
                    <span className="font-medium">{label}</span>
                    <span className="hidden text-xs font-normal text-muted-foreground md:block">{hint}</span>
                  </span>
                </Button>
              ))}
            </nav>

            <div className="grid min-w-0 content-start gap-6">
              {currentSection === 'env' && (
                <EnvSection repoName={name} canWrite={can('app.env.write', name)} initialKey={typeof router.query.key === 'string' ? router.query.key : ''} onConfirm={setConfirm} />
              )}
              {currentSection === 'rollout' && <CanaryPanel repoName={name} part="strategy" />}
              {currentSection === 'domains' && <AppDomains repoName={name} />}
              {currentSection === 'public' && <PublicUrl repoName={name} />}
              {currentSection === 'alerts' && <AlertSettings repoName={name} />}
              {currentSection === 'production' && <ProductionPanel repoName={name} />}
              {currentSection === 'forks' && <ForksPanel repoName={name} />}
              {currentSection === 'access' && <AppAccess repoName={name} />}
              {currentSection === 'danger' && (
                <>
                  <QuarantineButton repoName={name} />
                  <ChaosDrillButton repoName={name} />
                </>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      <Confirm confirm={confirm} onClose={() => setConfirm(null)} />
    </AppShell>
  )
}
