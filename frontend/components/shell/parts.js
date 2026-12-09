// Small pieces every page shares, made only from shadcn/ui components.
import { forwardRef } from 'react'
import { AlertCircle, Lock } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/cn'
import { formatDate } from '@/lib/utils'

export function PageHeader({ title, description, actions }) {
  return (
    <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-1">
        <h1 className="font-display text-3xl font-bold tracking-tight">{title}</h1>
        {description && <div className="max-w-2xl text-sm text-muted-foreground">{description}</div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
    </div>
  )
}

export function PageLoading() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-9 w-56" />
      <Skeleton className="h-4 w-96 max-w-full" />
      <div className="grid gap-4 sm:grid-cols-3"><Skeleton className="h-28" /><Skeleton className="h-28" /><Skeleton className="h-28" /></div>
      <Skeleton className="h-48 w-full" />
    </div>
  )
}

export function NoAccess({ title }) {
  return (
    <Alert className="max-w-lg">
      <Lock />
      <AlertTitle>{title || 'You do not have access to this'}</AlertTitle>
      <AlertDescription>Ask the owner of your organization to change your role.</AlertDescription>
    </Alert>
  )
}

export function ErrorAlert({ children, className }) {
  if (!children) return null
  return (
    <Alert variant="destructive" className={cn('mb-4', className)}>
      <AlertCircle />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}

export function Empty({ icon: Icon, title, children, action }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      {Icon && <div className="mb-1 flex size-11 items-center justify-center rounded-full bg-accent text-accent-foreground"><Icon className="size-5" /></div>}
      {title && <p className="font-medium">{title}</p>}
      {children && <div className="max-w-sm text-sm text-muted-foreground">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

const ROLE = { owner: 'Owner', developer: 'Developer', viewer: 'Viewer' }
export function RoleBadge({ role }) {
  if (!role) return null
  return <Badge variant={role === 'owner' ? 'info' : 'secondary'}>{ROLE[role] || role}</Badge>
}

// Status of an app or a deployment, in one consistent set of colors.
const GOOD = ['up', 'healthy', 'running', 'active', 'deployed', 'success', 'promoted', 'recovered', 'passed']
const BUSY = ['awaiting_approval', 'rolling out', 'deploying', 'started', 'cloned', 'built', 'verifying', 'rollback_started', 'rolling_back', 'queued', 'building', 'pending', 'promoting', 'starting', 'provisioning', 'ssl_provisioning', 'importing', 'degraded', 'rolled_back']
const BAD = ['rejected', 'down', 'quarantined', 'failed', 'error', 'crashed', 'crashing', 'aborted', 'not_recovered', 'blocked']
export function StatusBadge({ status, children }) {
  const s = String(status || 'unknown').toLowerCase()
  const variant = GOOD.includes(s) ? 'success' : BUSY.includes(s) ? 'warning' : (BAD.includes(s) || s.startsWith('failed')) ? 'danger' : 'secondary'
  return (
    <Badge variant={variant} className="gap-1.5">
      <span className={cn('size-1.5 rounded-full bg-current', variant === 'warning' && 'animate-pulse')} />
      {children || String(status || 'unknown').replace(/_/g, ' ').toLowerCase()}
    </Badge>
  )
}

// A dark, scrolling box for log output.
// Pipeline lines look like "[2026-12-04T17:44:08Z] [INFO] [deploy-id] message": show a short local time, colour the
// level, and drop the deployment id (the page already says which deployment it is). Other lines are shown as they are.
const LOG_LINE = /^\[(\d{4}-\d\d-\d\dT[^\]]+)\]\s+\[(\w+)\]\s+(?:\[[^\]]*\]\s+)?(.*)$/
function LogLine({ text }) {
  const m = LOG_LINE.exec(String(text))
  if (!m) return <div className="break-words whitespace-pre-wrap">{text}</div>
  const t = new Date(m[1])
  const level = m[2].toUpperCase()
  const bad = level === 'ERROR' || level === 'FATAL'
  return (
    <div className={cn('flex gap-3', bad && 'text-[#FF8A75]', level === 'WARN' && 'text-[#F2C46D]')}>
      <span className="shrink-0 text-[#8F8B80] tabular-nums" title={m[1]}>{isNaN(t) ? m[1] : t.toLocaleTimeString([], { hour12: false })}</span>
      <span className="min-w-0 break-words whitespace-pre-wrap">{m[3]}</span>
    </div>
  )
}

export const LogBox = forwardRef(function LogBox({ lines, empty = 'Waiting for output…', className, children }, ref) {
  return (
    <div ref={ref} className={cn('max-h-[28rem] overflow-auto rounded-lg bg-[#121210] p-4 font-mono text-xs leading-relaxed text-[#E8E4DA]', className)}>
      {children || ((!lines || lines.length === 0)
        ? <span className="text-[#8F8B80]">{empty}</span>
        : lines.map((l, i) => <LogLine key={i} text={l} />))}
    </div>
  )
})

// Server times without a zone ("2026-12-04 21:31:05") are UTC.
export function when(t) {
  if (!t) return ''
  return formatDate(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${String(t).replace(' ', 'T')}Z`)
}
export const utc = (t) => (t && !/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? `${String(t).replace(' ', 'T')}Z` : t)

// GitHub mark (lucide no longer ships brand icons). Sized like a lucide icon.
export function Github(props) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.1 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3" />
    </svg>
  )
}
