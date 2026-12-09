// Manual app setup: a repository URL plus a few settings, then environment variables. Data: POST /apps/import.
// Sentinel builds from the repository's Dockerfile, so there are no build or start commands.
import { useState } from 'react'
import { useRouter } from 'next/router'
import { Plus, Trash2, Rocket } from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, ErrorAlert } from '@/components/shell/parts'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import api from '@/lib/api'
import { useGuard, useAuth } from '@/lib/AuthContext'

const crumbs = [{ label: 'Apps', href: '/dashboard/apps' }]

function Field({ id, label, hint, ...props }) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} {...props} />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

export default function CreatePage() {
  useGuard()
  const { refreshAccess } = useAuth()
  const router = useRouter()
  const [f, setF] = useState({ name: '', repo: '', branch: '', port: '3000', health: '/health' })
  const [env, setEnv] = useState([{ key: '', value: '' }])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const set = (k) => (e) => setF(x => ({ ...x, [k]: e.target.value }))
  const setEnvAt = (i, k, v) => setEnv(list => list.map((x, j) => (j === i ? { ...x, [k]: v } : x)))

  const create = async (e) => {
    e.preventDefault()
    setError('')
    if (!f.name.trim()) return setError('Give the app a name.')
    if (!f.repo.trim()) return setError('Add the GitHub repository URL.')
    setBusy(true)
    try {
      const vars = {}
      env.filter(x => x.key.trim()).forEach(x => { vars[x.key.trim()] = x.value })
      const name = f.name.trim()
      await api.importGithubRepo({
        repo_name: name,
        repo_url: f.repo.trim().replace(/\/$/, ''),
        branch: f.branch.trim() || undefined, // empty: the repository's default branch
        container_port: parseInt(f.port, 10) || 3000,
        health_path: f.health.trim() || '/health',
        env: Object.keys(vars).length ? vars : undefined,
      })
      // The person's permissions list the apps they can reach; reload it so the new app's page is not read-only.
      await refreshAccess()
      router.push(`/dashboard/apps/${encodeURIComponent(name)}`)
    } catch (err) { setError(err.message || 'Could not create the app.') } finally { setBusy(false) }
  }

  return (
    <AppShell title="Manual setup" crumbs={crumbs}>
      <PageHeader title="New app" description="Point Sentinel at a repository. It builds, checks and deploys it." />
      <form onSubmit={create} className="grid max-w-3xl gap-6">
        <ErrorAlert className="mb-0">{error}</ErrorAlert>
        <Card>
          <CardHeader>
            <CardTitle>Source</CardTitle>
            <CardDescription>Where the code lives.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field id="name" label="App name" placeholder="my-app" value={f.name} onChange={set('name')} />
            <Field id="branch" label="Branch" placeholder="main" value={f.branch} onChange={set('branch')} />
            <div className="sm:col-span-2"><Field id="repo" label="GitHub repository URL" placeholder="https://github.com/you/repo" value={f.repo} onChange={set('repo')} /></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Build and run</CardTitle>
            <CardDescription>Leave the commands empty to use the Dockerfile in the repository.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field id="port" label="Container port" placeholder="3000" inputMode="numeric" value={f.port} onChange={set('port')} />
            <Field id="health" label="Health check path" placeholder="/health" value={f.health} onChange={set('health')} hint="Sentinel calls this to know the app is up." />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Environment variables</CardTitle>
            <CardDescription>Stored encrypted. You can change them later on the app&apos;s Environment tab.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2">
            {env.map((x, i) => (
              <div key={i} className="flex gap-2">
                <Input className="w-2/5 font-mono" placeholder="KEY" value={x.key} onChange={e => setEnvAt(i, 'key', e.target.value)} aria-label="Variable name" />
                <Input className="flex-1 font-mono" placeholder="value" value={x.value} onChange={e => setEnvAt(i, 'value', e.target.value)} aria-label="Variable value" />
                <Button type="button" variant="ghost" size="icon" onClick={() => setEnv(l => l.filter((_, j) => j !== i))} aria-label="Remove variable"><Trash2 /></Button>
              </div>
            ))}
          </CardContent>
          <CardFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setEnv(l => [...l, { key: '', value: '' }])}><Plus /> Add variable</Button>
          </CardFooter>
        </Card>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => router.push('/dashboard/apps')}>Cancel</Button>
          <Button type="submit" disabled={busy}><Rocket /> {busy ? 'Creating…' : 'Create and deploy'}</Button>
        </div>
      </form>
    </AppShell>
  )
}
