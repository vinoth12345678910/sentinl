// Crash autopsy page. /dashboard/apps/<app>/autopsy?id=<autopsyId> shows one autopsy (the link in crash alerts);
// without ?id it lists the autopsies of the app, newest first.
import { useState, useEffect } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { ArrowRight, Siren } from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, PageLoading, Empty, ErrorAlert } from '@/components/shell/parts'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import AutopsyTimeline from '@/components/autopsy/AutopsyTimeline'
import api from '@/lib/api'
import { useGuard } from '@/lib/AuthContext'
import { formatDate } from '@/lib/utils'

export default function AutopsyPage() {
  useGuard()
  const router = useRouter()
  const name = router.isReady && typeof router.query.name === 'string' ? router.query.name : ''
  const id = router.isReady ? router.query.id : null
  const [autopsy, setAutopsy] = useState(null)
  const [list, setList] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!router.isReady || !name) return
    setLoading(true); setError('')
    const req = id ? api.getAutopsy(id).then(setAutopsy) : api.listAutopsies(name).then(l => setList(Array.isArray(l) ? l : []))
    req.catch(e => setError(e.status === 404 ? 'This autopsy was not found, or you do not have access to it.' : e.message)).finally(() => setLoading(false))
  }, [router.isReady, name, id])

  const crumbs = [{ label: 'Apps', href: '/dashboard/apps' }, { label: name || 'App', href: `/dashboard/apps/${encodeURIComponent(name)}?tab=logs` }]
  if (!router.isReady || loading) return <AppShell title="Crash autopsy" crumbs={crumbs}><PageLoading /></AppShell>

  return (
    <AppShell title="Crash autopsy" crumbs={crumbs}>
      <PageHeader title="Crash autopsy" description="What happened, what changed, and how Sentinel recovered." />
      <ErrorAlert>{error}</ErrorAlert>
      {id && autopsy && <AutopsyTimeline autopsy={autopsy} onChange={setAutopsy} />}
      {!id && !error && (
        <Card className="gap-0 py-0">
          {list.length === 0 ? <Empty icon={Siren} title="No crashes recorded for this app" /> : (
            <ul className="divide-y">
              {list.map(a => (
                <li key={a.id}>
                  <Link href={`/dashboard/apps/${encodeURIComponent(name)}/autopsy?id=${encodeURIComponent(a.id)}`} className="flex items-center gap-3 px-6 py-3.5 hover:bg-muted/60">
                    <Badge variant="danger">{String(a.reason).replace('_', ' ')}</Badge>
                    {a.drill && <Badge variant="info">drill</Badge>}
                    <Badge variant={a.rollback_status === 'success' ? 'success' : 'secondary'}>rollback: {a.rollback_status}</Badge>
                    <span className="flex-1" />
                    <span className="text-xs text-muted-foreground">{a.detected_at ? formatDate(a.detected_at) : ''}</span>
                    <ArrowRight className="size-4 text-muted-foreground" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </AppShell>
  )
}
