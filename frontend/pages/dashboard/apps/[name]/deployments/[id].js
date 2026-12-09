// One deployment: details and the build log (saved lines, then a live stream while it runs).
// Data: GET /deployments/:id, GET /deployments/:id/logs, SSE /deployments/:id/logs/stream.
import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import AppShell from '@/components/shell/AppShell'
import { CircleX, LoaderCircle } from 'lucide-react'
import { PageHeader, PageLoading, StatusBadge, Empty, LogBox } from '@/components/shell/parts'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import api from '@/lib/api'
import { useGuard } from '@/lib/AuthContext'
import { formatDate } from '@/lib/utils'

function Fact({ label, children }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 truncate text-sm font-medium">{children}</dd>
    </div>
  )
}

export default function DeploymentDetailPage() {
  useGuard()
  const router = useRouter()
  const name = typeof router.query.name === 'string' ? router.query.name : ''
  const id = router.query.id || ''
  const [dep, setDep] = useState(undefined)
  const [logs, setLogs] = useState([])
  const box = useRef(null)

  useEffect(() => {
    if (!id) return
    Promise.all([api.getDeployment(id).catch(() => null), api.getDeploymentLogs(id).catch(() => null)])
      .then(([d, l]) => { setDep(d); if (Array.isArray(l?.logs)) setLogs(l.logs) })
  }, [id])

  // Live build log while the deployment runs.
  useEffect(() => {
    if (!id || !name || !api.token) return undefined
    const es = new EventSource(`${process.env.NEXT_PUBLIC_API_URL || ''}/deployments/${encodeURIComponent(id)}/logs/stream?token=${encodeURIComponent(api.token)}`)
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data)
        if (data.line || data.log) setLogs(prev => [...prev, data.line || data.log])
        if (data.state || data.status) setDep(prev => (prev ? { ...prev, state: data.state || data.status } : prev))
      } catch { setLogs(prev => [...prev, ev.data]) }
    }
    es.onerror = () => es.close()
    return () => es.close()
  }, [id, name])

  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight }, [logs])

  const crumbs = [{ label: 'Apps', href: '/dashboard/apps' }, { label: name || 'App', href: `/dashboard/apps/${encodeURIComponent(name)}?tab=deployments` }]
  if (!id || dep === undefined) return <AppShell title="Deployment" crumbs={crumbs}><PageLoading /></AppShell>
  if (!dep) return <AppShell title="Not found" crumbs={crumbs}><Card><Empty title="Deployment not found" /></Card></AppShell>

  const sha = dep.commit_hash || dep.commit || ''
  const running = ['PENDING', 'STARTED', 'CLONED', 'BUILT', 'DEPLOYED', 'VERIFYING', 'HEALTHY', 'ROLLBACK_STARTED', 'ROLLING_BACK'].includes(dep.state || dep.status)
  const took = dep.created_at && dep.updated_at ? Math.max(0, Math.round((new Date(dep.updated_at) - new Date(dep.created_at)) / 1000)) : null

  return (
    <AppShell title={`Deployment ${(sha || id).slice(0, 7)}`} crumbs={crumbs}>
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-3">Deployment <span className="font-mono text-2xl">{(sha || id).slice(0, 7)}</span> <StatusBadge status={dep.state || dep.status || 'pending'} /></span>}
        description={`${dep.branch || 'main'}${dep.pusher ? ` · by ${dep.pusher}` : ''}${dep.created_at ? ` · ${formatDate(dep.created_at)}` : ''}`}
      />
      {dep.failure_reason && (
        <Alert variant="destructive" className="mb-6 border-destructive/30 bg-destructive/5">
          <CircleX />
          <AlertTitle>Why it failed</AlertTitle>
          <AlertDescription className="[overflow-wrap:anywhere]">{dep.failure_reason}</AlertDescription>
        </Alert>
      )}

      <Card className="mb-6 py-4">
        <CardContent>
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            <Fact label="Commit"><code className="font-mono" title={sha}>{sha ? sha.slice(0, 12) : '—'}</code></Fact>
            <Fact label="Branch">{dep.branch || '—'}</Fact>
            <Fact label="Triggered by">{dep.pusher || '—'}</Fact>
            <Fact label="Took">{took != null && !running ? `${took}s` : running ? 'still running' : '—'}</Fact>
            <Fact label="Deployment ID"><code className="font-mono text-xs" title={dep.deployment_id || id}>{dep.deployment_id || id}</code></Fact>
            {dep.target_deployment_id && <Fact label="Restored version"><code className="font-mono text-xs">{dep.target_deployment_id}</code></Fact>}
            {dep.autopsy_id && (
              <Fact label="Caused by a crash">
                <Link href={`/dashboard/apps/${encodeURIComponent(name)}/autopsy?id=${encodeURIComponent(dep.autopsy_id)}`} className="text-primary hover:underline">Open the autopsy</Link>
              </Fact>
            )}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">Build log {running && <LoaderCircle className="size-4 animate-spin text-muted-foreground" />}</CardTitle>
          <CardDescription>{running ? 'Follows the build live.' : `${logs.length} lines`}</CardDescription>
        </CardHeader>
        <CardContent><LogBox ref={box} lines={logs} className="max-h-[36rem]" empty="No log lines yet." /></CardContent>
      </Card>
    </AppShell>
  )
}
