// Members, roles and invite links (owner only). Data: /members, /invites, /orgs/me.
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import { Copy, Plus } from 'lucide-react'
import AdminLayout from '@/components/shell/AppShell'
import { PageHeader, PageLoading, NoAccess, ErrorAlert, RoleBadge } from '@/components/shell/parts'
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import api from '@/lib/api'
import { useAuth, useGuard } from '@/lib/AuthContext'
import { formatDate } from '@/lib/utils'

const ROLE_HELP = {
  owner: 'Everything, on every app. Manages people, roles and keys.',
  developer: 'Deploys, rolls back and edits settings on the apps they create or are given.',
  viewer: 'Read-only on the apps they are given. Never sees variable values.',
}

function InviteDialog({ open, onOpenChange, apps, onCreated }) {
  const [role, setRole] = useState('developer')
  const [chosen, setChosen] = useState([])
  const [note, setNote] = useState('')
  const [hours, setHours] = useState('72')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [link, setLink] = useState('')

  useEffect(() => { if (open) { setRole('developer'); setChosen([]); setNote(''); setHours('72'); setError(''); setLink('') } }, [open])

  const toggle = (name) => setChosen(c => c.includes(name) ? c.filter(x => x !== name) : [...c, name])

  const create = async () => {
    setBusy(true); setError('')
    try {
      const r = await api.createInvite({ role, apps: role === 'owner' ? [] : chosen, note: note.trim(), expires_in_hours: Number(hours) })
      setLink(`${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH || ''}${r.path}`)
      onCreated()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const copy = async () => {
    try { await navigator.clipboard.writeText(link); toast.success('Link copied') } catch { toast.error('Could not copy. Select the link and copy it.') }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {link ? (
          <>
            <DialogHeader>
              <DialogTitle>Invite link ready</DialogTitle>
              <DialogDescription>Send this link to the person. It is shown only once and works for one sign-up.</DialogDescription>
            </DialogHeader>
            <div className="flex gap-2">
              <Input readOnly value={link} className="font-mono text-xs" onFocus={e => e.target.select()} />
              <Button variant="outline" size="icon" onClick={copy} aria-label="Copy link"><Copy /></Button>
            </div>
            <DialogFooter><Button onClick={() => onOpenChange(false)}>Done</Button></DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Invite someone</DialogTitle>
              <DialogDescription>Creates a one-time sign-up link. There is no email: you send it yourself.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-4">
              <div className="grid gap-2">
                <Label>Role</Label>
                <Select value={role} onValueChange={setRole}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="developer">Developer</SelectItem>
                    <SelectItem value="viewer">Viewer</SelectItem>
                    <SelectItem value="owner">Owner</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">{ROLE_HELP[role]}</p>
              </div>
              {role !== 'owner' && (
                <div className="grid gap-2">
                  <Label>Apps they can reach</Label>
                  {apps.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No apps yet. You can give access later.</p>
                  ) : (
                    <div className="grid max-h-40 gap-2 overflow-auto rounded-md border p-3">
                      {apps.map(a => (
                        <label key={a} className="flex items-center gap-2 text-sm">
                          <Checkbox checked={chosen.includes(a)} onCheckedChange={() => toggle(a)} />
                          {a}
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="grid gap-2">
                <Label htmlFor="invite-note">Note (only you see it)</Label>
                <Input id="invite-note" maxLength={120} value={note} onChange={e => setNote(e.target.value)} placeholder="New frontend developer" />
              </div>
              <div className="grid gap-2">
                <Label>Link expires after</Label>
                <Select value={hours} onValueChange={setHours}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="24">1 day</SelectItem>
                    <SelectItem value="72">3 days</SelectItem>
                    <SelectItem value="168">7 days</SelectItem>
                    <SelectItem value="720">30 days</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button onClick={create} disabled={busy}>{busy ? 'Creating…' : 'Create link'}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

export default function AdminMembersPage() {
  const { user, loading: authLoading } = useGuard()
  const { can, org, mode, refreshAccess } = useAuth()
  const [members, setMembers] = useState(null)
  const [invites, setInvites] = useState([])
  const [apps, setApps] = useState([])
  const [error, setError] = useState('')
  const [dialog, setDialog] = useState(false)
  const [removing, setRemoving] = useState(null)
  const [orgName, setOrgName] = useState('')

  const allowed = can('members.manage')

  const load = useCallback(() => {
    Promise.all([api.listMembers(), api.listInvites(), api.listApps().catch(() => [])])
      .then(([m, i, a]) => {
        setMembers(Array.isArray(m) ? m : [])
        setInvites(Array.isArray(i) ? i : [])
        setApps(Array.isArray(a) ? a.map(x => x.repo_name || x.name).filter(Boolean) : [])
        setError('')
      })
      .catch(e => { setMembers([]); setError(e.message) })
  }, [])

  useEffect(() => { if (allowed) load() }, [allowed, load])
  useEffect(() => { if (org) setOrgName(org.name) }, [org])

  const changeRole = async (m, role) => {
    try { await api.updateMemberRole(m.id, role); toast.success(`${m.username} is now ${role}`); load(); refreshAccess() }
    catch (e) { toast.error(e.message); load() }
  }
  const remove = async () => {
    const m = removing
    setRemoving(null)
    try { await api.removeMember(m.id); toast.success(`${m.username} was removed`); load() } catch (e) { toast.error(e.message) }
  }
  const revoke = async (i) => {
    try { await api.revokeInvite(i.id); toast.success('Invite revoked'); load() } catch (e) { toast.error(e.message) }
  }
  const rename = async () => {
    try { await api.renameOrg(orgName.trim()); toast.success('Organization renamed'); refreshAccess() } catch (e) { toast.error(e.message) }
  }

  if (authLoading || (user && !org && !members)) return <AdminLayout title="Members"><PageLoading /></AdminLayout>
  if (!allowed) return <AdminLayout title="Members"><NoAccess title="Only owners can manage members" /></AdminLayout>
  if (members === null) return <AdminLayout title="Members"><PageLoading /></AdminLayout>

  const owners = members.filter(m => m.role === 'owner').length
  const pending = invites.filter(i => i.status === 'pending')

  return (
    <AdminLayout title="Members">
      <PageHeader
        title="Members"
        description="Who is in your organization and what they can do. Role changes apply at once. To choose which apps someone can reach, use the app's Access tab."
        actions={<Button onClick={() => setDialog(true)}><Plus /> Invite</Button>}
      />
      <ErrorAlert>{error}</ErrorAlert>

      <Card className="py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-6">Name</TableHead>
              <TableHead>Apps</TableHead>
              <TableHead>Joined</TableHead>
              <TableHead>Role</TableHead>
              <TableHead className="pr-6 text-right"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map(m => {
              const reach = new Set([...(m.apps?.owned || []), ...(m.apps?.granted || [])])
              const isMe = user && (m.id === user.id || m.username === user.username)
              const lastOwner = m.role === 'owner' && owners <= 1
              return (
                <TableRow key={m.id}>
                  <TableCell className="pl-6">
                    <div className="flex items-center gap-2 font-medium">{m.username}{isMe && <Badge variant="outline">you</Badge>}</div>
                    <div className="text-xs text-muted-foreground">{m.email}</div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{m.role === 'owner' ? 'All' : reach.size}</TableCell>
                  <TableCell className="text-muted-foreground">{m.created_at ? formatDate(m.created_at) : '—'}</TableCell>
                  <TableCell>
                    <Select value={m.role} onValueChange={v => changeRole(m, v)} disabled={lastOwner}>
                      <SelectTrigger size="sm" className="w-32" aria-label={`Role of ${m.username}`} title={lastOwner ? 'There must always be one owner' : undefined}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="owner">Owner</SelectItem>
                        <SelectItem value="developer">Developer</SelectItem>
                        <SelectItem value="viewer">Viewer</SelectItem>
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell className="pr-6 text-right">
                    <Button variant="ghost" size="sm" onClick={() => setRemoving(m)} disabled={isMe || lastOwner}>Remove</Button>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Invite links</CardTitle>
          <CardDescription>{pending.length ? `${pending.length} waiting to be used` : 'Each link works once. The full link is never shown again after it is created.'}</CardDescription>
        </CardHeader>
        <CardContent>
          {invites.length === 0 ? (
            <p className="text-sm text-muted-foreground">No invites yet.</p>
          ) : (
            <ul className="divide-y">
              {invites.map(i => (
                <li key={i.id} className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <RoleBadge role={i.role} />
                      <Badge variant={i.status === 'pending' ? 'outline' : 'secondary'}>{i.status}</Badge>
                      {i.note && <span>{i.note}</span>}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {i.status === 'used' ? `Used by ${i.used_by}` : `Expires ${formatDate(i.expires_at)}`}
                      {i.apps && i.apps.length ? ` · ${i.apps.join(', ')}` : ''}
                      {i.created_by ? ` · by ${i.created_by}` : ''}
                    </div>
                  </div>
                  {i.status === 'pending' && <Button variant="ghost" size="sm" onClick={() => revoke(i)}>Revoke</Button>}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>How you work</CardTitle>
          <CardDescription>
            Solo: every deploy goes straight through. Team: developers deploy previews from their own branches or forks, and an owner approves production.
            Inviting someone switches to Team by itself.
          </CardDescription>
        </CardHeader>
        <CardFooter className="gap-2">
          {['solo', 'team'].map(m => (
            <Button key={m} variant={mode === m ? 'default' : 'outline'} disabled={mode === m}
              onClick={async () => { try { await api.setOrgMode(m); toast.success(m === 'team' ? 'Team rules are on' : 'Back to solo'); refreshAccess() } catch (e) { toast.error(e.message) } }}>
              {m === 'solo' ? 'Solo' : 'Team'}
            </Button>
          ))}
        </CardFooter>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Organization name</CardTitle>
        </CardHeader>
        <CardContent>
          <Input className="max-w-sm" maxLength={80} value={orgName} onChange={e => setOrgName(e.target.value)} aria-label="Organization name" />
        </CardContent>
        <CardFooter>
          <Button variant="outline" onClick={rename} disabled={!orgName.trim() || (org && orgName.trim() === org.name)}>Save</Button>
        </CardFooter>
      </Card>

      <InviteDialog open={dialog} onOpenChange={setDialog} apps={apps} onCreated={load} />

      <AlertDialog open={!!removing} onOpenChange={o => { if (!o) setRemoving(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.username}?</AlertDialogTitle>
            <AlertDialogDescription>They are signed out at once. Apps they created stay and move to you.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={remove}>Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AdminLayout>
  )
}
