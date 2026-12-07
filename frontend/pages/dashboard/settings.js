// Account settings: who you are and the GitHub connection. Data: GET /users/me, POST /auth/github/disconnect.
import { useState, useEffect } from 'react'
import { useRouter } from 'next/router'
import { toast } from 'sonner'
import { CircleCheck, Copy, TerminalSquare, Mail, CalendarDays, AtSign } from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, PageLoading, ErrorAlert, RoleBadge, Github } from '@/components/shell/parts'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import api from '@/lib/api'
import { useGuard, useAuth } from '@/lib/AuthContext'
import { formatDate } from '@/lib/utils'
import GithubConnect from '@/components/github/GithubConnect'

const GITHUB_ERRORS = {
  not_authenticated: 'You must be signed in to connect GitHub.',
  state_mismatch: 'That GitHub sign-in did not start from this browser, so it was refused. Please try again.',
  session_expired: 'Your session expired. Sign in again and retry.',
  callback_failed: 'Connecting GitHub failed. Please try again.',
  missing_code: 'GitHub did not return an authorization code.',
}

const ROLE_TEXT = {
  owner: 'You can do everything: apps, members, keys, server logs and the security audit.',
  admin: 'You can manage apps and members.',
  developer: 'You can deploy and change the apps you have access to.',
  viewer: 'You can look at the apps you have access to, but not change them or see secrets.',
}

function Field({ icon: Icon, label, children }) {
  return (
    <div className="flex items-center gap-3 py-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground"><Icon className="size-4" /></span>
      <span className="w-32 shrink-0 text-sm text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-sm">{children}</span>
    </div>
  )
}

function Command({ cmd }) {
  const copy = async () => { try { await navigator.clipboard.writeText(cmd); toast.success('Copied') } catch { toast.message(cmd) } }
  return (
    <div className="flex items-center gap-2 rounded-lg bg-[#121210] py-1.5 pr-1.5 pl-3 font-mono text-xs text-[#E8E4DA]">
      <span className="text-primary">$</span>
      <span className="min-w-0 flex-1 truncate">{cmd}</span>
      <Button variant="ghost" size="icon" className="size-7 text-[#8F8B80] hover:bg-white/10 hover:text-white" onClick={copy} aria-label={`Copy ${cmd}`}><Copy className="size-3.5" /></Button>
    </div>
  )
}

export default function SettingsPage() {
  useGuard()
  const { role } = useAuth()
  const router = useRouter()
  const [me, setMe] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const { github, github_error } = router.query

  useEffect(() => { api.getMe().then(setMe).catch(() => setMe({})) }, [])

  const disconnect = async () => {
    setBusy(true)
    try {
      await api.disconnectGithub()
      setMe(m => ({ ...m, github_id: null, github_username: null }))
      toast.success('GitHub disconnected')
    } catch (e) { toast.error(e.message || 'Could not disconnect') } finally { setBusy(false); setConfirm(false) }
  }

  if (!me) return <AppShell title="Settings"><PageLoading /></AppShell>

  return (
    <AppShell title="Settings">
      <PageHeader title="Settings" description="Your account, GitHub and the command line." />

      {github === 'connected' && (
        <Alert className="mb-4 border-success/30 bg-success-soft text-success">
          <CircleCheck /><AlertDescription className="text-success">GitHub is connected.</AlertDescription>
        </Alert>
      )}
      <ErrorAlert>{github_error ? (GITHUB_ERRORS[github_error] || `GitHub error: ${github_error}`) : ''}</ErrorAlert>

      <Card className="mb-6">
        <CardContent className="flex flex-wrap items-center gap-4">
          <span className="flex size-14 items-center justify-center rounded-full bg-primary font-display text-2xl font-bold text-primary-foreground uppercase">{String(me.username || '?').slice(0, 1)}</span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-display text-xl font-semibold">{me.username || '—'}</span>
              <RoleBadge role={role} />
            </div>
            <p className="text-sm text-muted-foreground">{ROLE_TEXT[role] || 'Your role decides what you can see and change.'}</p>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="gap-2">
          <CardHeader><CardTitle>Account</CardTitle></CardHeader>
          <CardContent className="divide-y">
            <Field icon={AtSign} label="Username"><span className="font-medium">{me.username || '—'}</span></Field>
            <Field icon={Mail} label="Email">{me.email || '—'}</Field>
            {me.created_at && <Field icon={CalendarDays} label="Member since">{formatDate(me.created_at)}</Field>}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Github className="size-4" /> GitHub</CardTitle>
            <CardDescription>Import repositories and deploy automatically when you push.</CardDescription>
          </CardHeader>
          <CardContent className="flex-1">
            {me.github_username ? (
              <div className="flex items-center gap-3 rounded-lg border bg-success-soft/60 px-4 py-3">
                <Github className="size-5" />
                <span className="flex-1 font-medium">{me.github_username}</span>
                <span className="inline-flex items-center gap-1.5 text-sm text-success"><CircleCheck className="size-4" /> Connected</span>
              </div>
            ) : (
              <div className="rounded-lg border border-dashed px-4 py-3 text-sm text-muted-foreground">
                Not connected yet. Connect it to pick repositories from a list instead of pasting links.
              </div>
            )}
          </CardContent>
          <CardFooter className="border-t">
            {me.github_username
              ? <Button variant="outline" onClick={() => setConfirm(true)}>Disconnect</Button>
              : <GithubConnect onConnected={() => api.getMe().then(setMe)} />}
          </CardFooter>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><TerminalSquare className="size-4" /> Use the command line</CardTitle>
            <CardDescription>The sentinel-cloud CLI does the same things as this dashboard from your terminal. Sign in once with your username and password.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2 md:grid-cols-2">
            <Command cmd={`npx sentinel-cloud login ${typeof window !== 'undefined' ? (process.env.NEXT_PUBLIC_API_URL || window.location.origin) : ''}`} />
            <Command cmd="sentinel apps" />
            <Command cmd="sentinel deploy <app> --branch main" />
            <Command cmd="sentinel logs <app> -f" />
          </CardContent>
        </Card>
      </div>

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect GitHub?</AlertDialogTitle>
            <AlertDialogDescription>Sentinel stops reading your repositories. Your GitHub account itself is not changed.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={disconnect} disabled={busy}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
