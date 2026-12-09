// Import a GitHub repository: pick a repo, set build settings in a dialog, then follow the first deployment.
// Data: GET /github/repos, POST /github/import, GET /deployments/:id (polled).
import { useState, useEffect } from 'react'
import { useRouter } from 'next/router'
import { toast } from 'sonner'
import Link from 'next/link'
import { Lock, Search, SquarePen, Rocket, ArrowRight } from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, PageLoading, ErrorAlert, StatusBadge, Empty, LogBox, Github } from '@/components/shell/parts'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import api from '@/lib/api'
import { useGuard, useAuth } from '@/lib/AuthContext'

const crumbs = [{ label: 'Apps', href: '/dashboard/apps' }]
const FIELDS = [
  { id: 'branch', label: 'Branch', placeholder: 'main' },
  { id: 'port', label: 'Container port', placeholder: '3000' },
  { id: 'health_path', label: 'Health check path', placeholder: '/health' },
]
const DEFAULTS = { branch: 'main', port: '3000', health_path: '/health' }
const isFinalState = (s) => Boolean(s) && (['SUCCESS', 'ROLLED_BACK', 'REJECTED', 'AWAITING_APPROVAL', 'CANCELLED'].includes(s) || s.startsWith('FAILED'))

export default function ImportPage() {
  useGuard()
  const { refreshAccess } = useAuth()
  const router = useRouter()
  const [repos, setRepos] = useState(null)
  const [notConnected, setNotConnected] = useState(false)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [repo, setRepo] = useState(null) // repo being configured in the dialog
  const [config, setConfig] = useState(DEFAULTS)
  const [deploying, setDeploying] = useState(null) // { repo, id, status, log[] }

  useEffect(() => {
    api.getGithubRepos()
      .then(d => setRepos(Array.isArray(d) ? d : []))
      .catch(e => { if (e.status === 412 || e.status === 401) setNotConnected(true); else setError(e.message || 'Could not list repositories'); setRepos([]) })
  }, [])

  // Follow the first deployment until it finishes.
  useEffect(() => {
    if (!deploying?.id || isFinalState(deploying.status)) return undefined
    const t = setInterval(async () => {
      try {
        const d = await api.getDeployment(deploying.id)
        if (!d) return
        setDeploying(x => {
          const status = d.state || d.status || x.status
          const log = isFinalState(status) && !isFinalState(x.status) ? [...x.log, `Deployment ${status}${d.failure_reason ? `: ${d.failure_reason}` : ''}`] : x.log
          return { ...x, status, log }
        })
      } catch { /* keep polling */ }
    }, 3000)
    return () => clearInterval(t)
  }, [deploying?.id, deploying?.status])

  const deploy = async (e) => {
    e.preventDefault()
    const r = repo
    setRepo(null); setError('')
    setDeploying({ repo: r, id: null, status: 'importing', log: ['Importing app…'] })
    try {
      const res = await api.importGithubRepo({
        repo_name: r.name,
        repo_url: r.url,
        branch: config.branch.trim() || 'main',
        container_port: parseInt(config.port, 10) || 3000,
        health_path: config.health_path.trim() || '/health',
      })
      refreshAccess() // the new app must show up in this person's permissions, or its page opens read-only
      const id = res?.app?.deployment_id
      const hook = res?.webhook
      if (hook && !hook.registered && hook.message) toast.message('Pushes will not deploy by themselves yet', { description: hook.message, duration: 12000 })
      if (res?.pending_approval) toast.message('Waiting for an owner', { description: 'The first production deploy needs an owner\'s approval.' })
      setDeploying(x => ({ ...x, id, status: id ? 'deploying' : 'SUCCESS', log: [...x.log, `Imported ${r.name}.`, id ? 'Building and deploying…' : 'Deployment started.'] }))
    } catch (err) { setError(err.message || 'Could not deploy'); setDeploying(null) }
  }

  if (!repos) return <AppShell title="Import" crumbs={crumbs}><PageLoading /></AppShell>

  const q = search.toLowerCase()
  const filtered = q ? repos.filter(r => r.full_name.toLowerCase().includes(q) || (r.language || '').toLowerCase().includes(q)) : repos
  const appHref = (name) => `/dashboard/apps/${encodeURIComponent(name || '')}`

  return (
    <AppShell title="Import from GitHub" crumbs={crumbs}>
      <PageHeader title="Import from GitHub" description="Pick a repository to deploy."
        actions={<Button variant="outline" asChild><Link href="/dashboard/create"><SquarePen /> Manual setup</Link></Button>} />
      <ErrorAlert>{error}</ErrorAlert>

      {deploying ? (
        <Card>
          <CardHeader>
            <CardTitle>Deploying {deploying.repo.full_name}</CardTitle>
            <CardAction><StatusBadge status={deploying.status} /></CardAction>
          </CardHeader>
          <CardContent className="grid gap-4">
            <LogBox lines={deploying.log} />
            {isFinalState(deploying.status) && (
              <div><Button onClick={() => router.push(appHref(deploying.repo.name))}>Open app <ArrowRight /></Button></div>
            )}
          </CardContent>
        </Card>
      ) : notConnected ? (
        <Card>
          <Empty icon={Github} title="Connect GitHub first"
            action={<Button asChild><Link href="/dashboard/settings"><Github /> Connect GitHub</Link></Button>}>
            Sentinel needs access to your repositories to import them. Or use <Link href="/dashboard/create" className="font-medium text-primary hover:underline">manual setup</Link>.
          </Empty>
        </Card>
      ) : (
        <>
          <div className="relative mb-4 max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="bg-card pl-8" placeholder="Search repositories" value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <Card className="gap-0 py-0">
            {filtered.length === 0 ? (
              <Empty icon={Github} title={search ? 'No repository matches' : 'No repositories found'} />
            ) : (
              <ul className="divide-y">
                {filtered.map(r => (
                  <li key={r.full_name} className="flex items-center gap-4 px-6 py-4">
                    <Github className="size-5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{r.full_name}</span>
                        {r.private && <Badge variant="secondary"><Lock /> private</Badge>}
                        {r.language && <Badge variant="outline">{r.language}</Badge>}
                      </div>
                      {r.description && <div className="truncate text-xs text-muted-foreground">{r.description}</div>}
                    </div>
                    {r.registered
                      ? <Button variant="outline" size="sm" asChild><Link href={appHref(r.name)}>Open</Link></Button>
                      : <Button size="sm" onClick={() => { setConfig({ ...DEFAULTS, branch: r.default_branch || 'main' }); setRepo(r) }}><Rocket /> Deploy</Button>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      <Dialog open={!!repo} onOpenChange={o => { if (!o) setRepo(null) }}>
        <DialogContent>
          <form onSubmit={deploy} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Deploy {repo?.full_name}</DialogTitle>
              <DialogDescription>Leave the commands empty to use the repository&apos;s Dockerfile.</DialogDescription>
            </DialogHeader>
            {FIELDS.map(x => (
              <div key={x.id} className="grid gap-2">
                <Label htmlFor={`cfg-${x.id}`}>{x.label}</Label>
                <Input id={`cfg-${x.id}`} className={x.mono ? 'font-mono' : undefined} placeholder={x.placeholder}
                  value={config[x.id]} onChange={e => setConfig(c => ({ ...c, [x.id]: e.target.value }))} />
              </div>
            ))}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRepo(null)}>Cancel</Button>
              <Button type="submit"><Rocket /> Deploy</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </AppShell>
  )
}
