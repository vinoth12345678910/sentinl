// Main dashboard: everyone sees the apps they can reach; owners also see the security score.
// Data: GET /overview (filtered on the server by the person's access), refreshed every 15 s.
import { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import {
  Plus, Boxes, HeartPulse, Siren, Rocket, ShieldCheck, ArrowRight, ExternalLink, Activity, CircleCheck, TriangleAlert,
  GitCommitHorizontal, Globe,
} from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageLoading, ErrorAlert, RoleBadge, StatusBadge, Empty, utc, Github } from '@/components/shell/parts'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/cn'
import api from '@/lib/api'
import { describe } from '@/lib/activity'
import { formatDate, timeAgo } from '@/lib/utils'
import { useGuard, useAuth } from '@/lib/AuthContext'

const UP = ['up', 'running', 'healthy']
const RESULT = { denied: ['danger', 'denied'], failed: ['warning', 'failed'] }
const greeting = () => { const h = new Date().getHours(); return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening' }
// Status light for an app: colour + pulse, always next to a text badge.
const light = (s) => (UP.includes(s) ? 'bg-success' : ['deploying', 'degraded', 'rolling out'].includes(s) ? 'bg-warning' : 'bg-destructive')

// The hero's right side: how many apps are up, as a ring, with a radar sweep turning inside it.
function HealthRadar({ up, total }) {
  const r = 52; const c = 2 * Math.PI * r
  const share = total ? up / total : 1
  const tone = !total || share === 1 ? '#13804A' : share >= 0.5 ? '#E0A030' : '#FF4F00'
  return (
    <div className="relative size-40 shrink-0">
      <div className="absolute inset-3 overflow-hidden rounded-full">
        <div className="absolute inset-0 animate-[spin_4s_linear_infinite]"
          style={{ background: 'conic-gradient(from 0deg, transparent 0deg, transparent 290deg, rgba(255,79,0,0.45) 360deg)' }} />
        <div className="absolute inset-[22%] rounded-full border border-white/10" />
        <div className="absolute inset-[40%] rounded-full border border-white/10" />
      </div>
      <svg viewBox="0 0 120 120" className="absolute inset-0 -rotate-90" role="img" aria-label={`${up} of ${total} apps up`}>
        <circle cx="60" cy="60" r={r} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="7" />
        <circle cx="60" cy="60" r={r} fill="none" stroke={tone} strokeWidth="7" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - share)} className="transition-all duration-1000" />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-display text-4xl font-bold text-white tabular-nums">{up}<span className="text-xl text-white/40">/{total}</span></span>
        <span className="text-[11px] tracking-wider text-white/50 uppercase">apps up</span>
      </div>
    </div>
  )
}

function Stat({ icon: Icon, label, value, note, tone, href, accent }) {
  const body = (
    <Card className={cn('relative h-full gap-2 overflow-hidden py-5 transition-all', href && 'hover:-translate-y-0.5 hover:shadow-md')}>
      <span className={cn('absolute inset-x-0 top-0 h-1', accent)} aria-hidden />
      <CardHeader className="px-5">
        <CardDescription className="flex items-center gap-2 whitespace-nowrap"><Icon className="size-4 shrink-0" /> {label}</CardDescription>
        <CardTitle className={cn('font-display text-3xl font-bold tabular-nums', tone)}>{value ?? '—'}</CardTitle>
      </CardHeader>
      {note && <CardContent className="truncate px-5 text-xs text-muted-foreground">{note}</CardContent>}
    </Card>
  )
  return href ? <Link href={href} className="block h-full">{body}</Link> : body
}

function AppCard({ a }) {
  return (
    <Link href={`/dashboard/apps/${encodeURIComponent(a.name)}`}
      className="group relative flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md">
      <div className="flex items-start gap-3">
        <span className="relative mt-1.5 flex size-2.5 shrink-0">
          <span className={cn('absolute inline-flex size-full animate-ping rounded-full opacity-60', light(a.status))} />
          <span className={cn('relative inline-flex size-2.5 rounded-full', light(a.status))} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{a.name}</div>
          <div className="truncate text-xs text-muted-foreground">{a.domain || 'No domain yet'}</div>
        </div>
        <StatusBadge status={a.status} />
      </div>
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-mono"><GitCommitHorizontal className="size-3.5" />{a.commit || '—'}</span>
        <span>{a.version}</span>
        <span className="capitalize">{a.strategy}</span>
        <span className="ml-auto">{a.last_deploy_at ? timeAgo(a.last_deploy_at) : 'never'}</span>
      </div>
      {a.public_url && (
        <a href={a.public_url} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}
          className="inline-flex items-center gap-1 self-start text-xs font-medium text-primary hover:underline"><Globe className="size-3.5" /> Open public URL <ExternalLink className="size-3" /></a>
      )}
      <ArrowRight className="absolute right-4 bottom-4 size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
    </Link>
  )
}

export default function DashboardPage() {
  const { user, loading: authLoading } = useGuard()
  const { can, role } = useAuth()
  const router = useRouter()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (authLoading || !user) return undefined
    const load = () => api.getOverview().then(d => { setData(d); setError('') }).catch(e => setError(e.message))
    load()
    const id = setInterval(load, 15000)
    return () => clearInterval(id)
  }, [user, authLoading])

  if (!data) return <AppShell title="Dashboard">{error ? <ErrorAlert>{error}</ErrorAlert> : <PageLoading />}</AppShell>

  const c = data.cards
  const canCreate = can('app.create')
  const r = data.role || role
  const apps = [...data.apps].sort((x, y) => Number(UP.includes(x.status)) - Number(UP.includes(y.status)))
  const up = data.apps.filter(a => UP.includes(a.status)).length
  const attention = data.apps.length - up
  const summary = data.apps.length === 0 ? 'No apps yet. Import one from GitHub to get started.'
    : attention === 0 ? 'Every app is up. Nothing needs you right now.'
      : `${attention} app${attention > 1 ? 's need' : ' needs'} attention${c.incidents_24h ? ` and ${c.incidents_24h} crash${c.incidents_24h > 1 ? 'es' : ''} in the last day` : ''}.`

  return (
    <AppShell title="Dashboard">
      {/* Hero: who you are, what needs you, and the health radar. */}
      <section className="relative mb-6 overflow-hidden rounded-2xl bg-[#121210] p-6 text-white shadow-lg md:p-8">
        <div aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.07]"
          style={{ backgroundImage: 'linear-gradient(white 1px, transparent 1px), linear-gradient(90deg, white 1px, transparent 1px)', backgroundSize: '28px 28px' }} />
        <div aria-hidden className="pointer-events-none absolute -top-24 -right-24 size-72 rounded-full bg-primary/30 blur-3xl" />
        <div className="relative flex flex-wrap items-center gap-8">
          <div className="min-w-0 flex-1">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-white/60">
              <span>{greeting()}, <span className="font-medium text-white">{user?.username}</span></span>
              <span>·</span>
              <span>{data.org ? data.org.name : 'Your workspace'}</span>
              <RoleBadge role={r} />
            </div>
            <h1 className="font-display text-3xl font-bold tracking-tight md:text-4xl">
              {attention === 0 && data.apps.length ? <>All clear. <span className="text-primary">Ship something.</span></> : data.apps.length ? <>{attention} to look at. <span className="text-primary">Let&apos;s land them.</span></> : <>Ready for <span className="text-primary">takeoff.</span></>}
            </h1>
            <p className="mt-2 max-w-xl text-white/70">{summary}</p>
            <div className="mt-5 flex flex-wrap gap-2">
              {canCreate && <Button onClick={() => router.push('/dashboard/import')}><Plus /> New app</Button>}
              <Button variant="outline" className="border-white/20 bg-white/5 text-white hover:bg-white/10 hover:text-white" asChild>
                <Link href="/dashboard/monitoring"><Activity /> Monitoring</Link>
              </Button>
            </div>
          </div>
          <HealthRadar up={up} total={data.apps.length} />
        </div>
      </section>

      <div className={cn('mb-6 grid grid-cols-2 gap-3 sm:gap-4', c.security_score !== null ? 'lg:grid-cols-5' : 'lg:grid-cols-4')}>
        <Stat icon={Boxes} label="Apps" value={c.apps} note="View all" href="/dashboard/apps" accent="bg-primary" />
        <Stat icon={HeartPulse} label="Healthy" value={`${c.healthy}/${c.apps}`} note={c.apps && c.healthy < c.apps ? `${c.apps - c.healthy} need attention` : 'All up'}
          tone={c.apps && c.healthy < c.apps ? 'text-warning' : 'text-success'} accent={c.apps && c.healthy < c.apps ? 'bg-warning' : 'bg-success'} />
        <Stat icon={Siren} label="Crashes, 24h" value={c.incidents_24h} note="Real crashes, not drills"
          tone={c.incidents_24h ? 'text-destructive' : undefined} accent={c.incidents_24h ? 'bg-destructive' : 'bg-success'} />
        <Stat icon={Rocket} label="Deploys today" value={c.deploys_today} note="Across every app" accent="bg-[#7FB8FF]" />
        {c.security_score !== null && (
          <Stat icon={ShieldCheck} label="Security" value={c.security_score} note="Out of 100 · open audit" href="/admin/audit-scan"
            tone={c.security_score >= 80 ? 'text-success' : c.security_score >= 60 ? 'text-warning' : 'text-destructive'}
            accent={c.security_score >= 80 ? 'bg-success' : c.security_score >= 60 ? 'bg-warning' : 'bg-destructive'} />
        )}
      </div>

      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <h2 className="font-display text-lg font-semibold">Apps</h2>
          <p className="text-sm text-muted-foreground">{attention ? 'The ones that need attention come first.' : 'Click one for deployments, logs and settings.'}</p>
        </div>
        {data.apps.length > 0 && <Button variant="ghost" size="sm" asChild><Link href="/dashboard/apps">View all <ArrowRight /></Link></Button>}
      </div>
      {data.apps.length === 0 ? (
        <Card className="mb-6">
          <Empty icon={Boxes} title="No apps yet"
            action={canCreate ? <Button onClick={() => router.push('/dashboard/import')}><Github /> Import from GitHub</Button> : null}>
            {canCreate ? 'Import a repository from GitHub and Sentinel builds, checks and deploys it.' : 'Ask the owner of your organization for access to an app.'}
          </Empty>
        </Card>
      ) : (
        <div className="mb-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {apps.slice(0, 6).map(a => <AppCard key={a.name} a={a} />)}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Recent activity</CardTitle>
            {can('trail.view') && <CardAction><Button variant="ghost" size="sm" asChild><Link href="/admin/trail">All activity <ArrowRight /></Link></Button></CardAction>}
          </CardHeader>
          <CardContent>
            {data.activity.length === 0 ? <p className="text-sm text-muted-foreground">Nothing yet.</p> : (
              <ol className="relative grid gap-3 border-l pl-5">
                {data.activity.slice(0, 7).map(e => (
                  <li key={e.id} className="relative">
                    <span className={cn('absolute top-1.5 -left-[25px] size-2.5 rounded-full ring-4 ring-card',
                      e.result === 'denied' ? 'bg-destructive' : e.result === 'failed' ? 'bg-warning' : 'bg-primary')} />
                    <div className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm">
                        <span className="font-medium">{e.user}</span>{' '}
                        <span className="text-muted-foreground">{describe(e.action) ? describe(e.action).replace(/^./, ch => ch.toLowerCase()) : e.action}</span>
                        {e.app && <span className="font-medium"> · {e.app}</span>}
                      </span>
                      {RESULT[e.result] && <Badge variant={RESULT[e.result][0]}>{RESULT[e.result][1]}</Badge>}
                      <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(utc(e.time))}</span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Crashes, last 24h</CardTitle>
            <CardDescription>Caught by Sentinel, with how it recovered.</CardDescription>
          </CardHeader>
          <CardContent>
            {data.incidents.length === 0 ? (
              <div className="flex items-center gap-3 rounded-xl bg-success-soft px-4 py-6 text-success">
                <span className="flex size-10 items-center justify-center rounded-full bg-success/15"><CircleCheck className="size-5" /></span>
                <div>
                  <div className="font-medium">No crashes in the last 24 hours</div>
                  <div className="text-sm text-success/80">The black box is recording. It will show up here if anything goes down.</div>
                </div>
              </div>
            ) : (
              <ul className="divide-y">
                {data.incidents.map(i => (
                  <li key={i.id}>
                    <Link href={`/dashboard/apps/${encodeURIComponent(i.app)}/autopsy?id=${encodeURIComponent(i.id)}`}
                      className="-mx-2 flex items-center gap-3 rounded-md px-2 py-2.5 hover:bg-muted">
                      <TriangleAlert className="size-4 text-destructive" />
                      <span className="font-medium">{i.app}</span>
                      <Badge variant="danger">{String(i.reason).replace('_', ' ')}</Badge>
                      {i.drill && <Badge variant="info">drill</Badge>}
                      <span className="flex-1 truncate text-xs text-muted-foreground">rollback: {i.rollback}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{formatDate(i.at)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </AppShell>
  )
}
