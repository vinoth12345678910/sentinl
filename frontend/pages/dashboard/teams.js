// Teams. Data: GET /teams, POST /teams.
import { useState, useEffect } from 'react'
import { toast } from 'sonner'
import { Plus, Users } from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, PageLoading, Empty } from '@/components/shell/parts'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import api from '@/lib/api'
import { useGuard } from '@/lib/AuthContext'

export default function TeamsPage() {
  useGuard()
  const [teams, setTeams] = useState(null)
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  const load = () => api.listTeams().then(d => setTeams(Array.isArray(d) ? d : [])).catch(() => setTeams([]))
  useEffect(() => { load() }, [])

  const create = async (e) => {
    e.preventDefault()
    if (!name.trim()) return
    setBusy(true)
    try { await api.createTeam({ name: name.trim() }); toast.success('Team created'); setName(''); setOpen(false); load() }
    catch (err) { toast.error(err.message) } finally { setBusy(false) }
  }

  if (!teams) return <AppShell title="Teams"><PageLoading /></AppShell>

  return (
    <AppShell title="Teams">
      <PageHeader title="Teams" description="Groups of people who work together." actions={<Button onClick={() => setOpen(true)}><Plus /> New team</Button>} />
      <Card className="gap-0 py-0">
        {teams.length === 0 ? (
          <Empty icon={Users} title="No teams yet" action={<Button variant="outline" onClick={() => setOpen(true)}><Plus /> New team</Button>} />
        ) : (
          <ul className="divide-y">
            {teams.map(t => {
              const n = t.member_count || t.members?.length || 0
              return (
                <li key={t.id} className="flex items-center gap-4 px-6 py-4">
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground"><Users className="size-5" /></div>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{t.name}</div>
                    {t.description && <div className="truncate text-xs text-muted-foreground">{t.description}</div>}
                  </div>
                  <span className="text-sm text-muted-foreground">{n} member{n === 1 ? '' : 's'}</span>
                </li>
              )
            })}
          </ul>
        )}
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <form onSubmit={create} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>New team</DialogTitle>
              <DialogDescription>Give the team a name. You can add people later.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-2">
              <Label htmlFor="team-name">Name</Label>
              <Input id="team-name" autoFocus maxLength={100} value={name} onChange={e => setName(e.target.value)} placeholder="Platform" />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create team'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </AppShell>
  )
}
