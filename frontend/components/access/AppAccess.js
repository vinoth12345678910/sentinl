// Who can reach one app (owner only). Data: GET/PUT /apps/:repo/access and GET /members.
// Owners always reach every app and the person who created the app always reaches it: only the others are listed.
import { useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import { Users } from 'lucide-react'
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { RoleBadge, Empty, ErrorAlert } from '@/components/shell/parts'
import api from '@/lib/api'

export default function AppAccess({ repoName }) {
  const [members, setMembers] = useState(null)
  const [creator, setCreator] = useState(null)
  const [selected, setSelected] = useState([])
  const [saved, setSaved] = useState([])
  // Branch rules per member, as text ("alice/*, hotfix"). Empty = any branch except production.
  const [rules, setRules] = useState({})
  const [savedRules, setSavedRules] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    Promise.all([api.listMembers(), api.getAppAccess(repoName)])
      .then(([m, a]) => {
        setMembers(Array.isArray(m) ? m : [])
        setCreator(a.creator || null)
        const ids = (a.granted || []).map(u => u.id)
        setSelected(ids); setSaved(ids)
        const text = {}
        for (const u of a.granted || []) text[u.id] = (u.branches || []).join(', ')
        setRules(text); setSavedRules(text)
      })
      .catch(e => { setMembers([]); setError(e.message) })
  }, [repoName])
  useEffect(() => { if (repoName) load() }, [repoName, load])

  const toggle = (id) => setSelected(s => (s.includes(id) ? s.filter(x => x !== id) : [...s, id]))
  const changed = selected.length !== saved.length || selected.some(id => !saved.includes(id))
    || selected.some(id => (rules[id] || '').trim() !== (savedRules[id] || '').trim())

  const save = async () => {
    setBusy(true); setError('')
    try {
      // Only people who stay selected carry rules; an empty box clears the rules (back to any non-production branch).
      const branches = {}
      for (const id of selected) branches[id] = (rules[id] || '').split(',').map(s => s.trim()).filter(Boolean)
      await api.setAppAccess(repoName, selected, branches)
      setSaved(selected); setSavedRules({ ...rules }); toast.success('Access saved', { description: 'It applies at once.' })
    }
    catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  // Owners and the creator reach the app anyway, so they are not listed.
  const others = (members || []).filter(m => m.role !== 'owner' && !(creator && m.id === creator.id))

  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="border-b pb-4">
        <CardTitle>Who can reach this app</CardTitle>
        <CardDescription>
          Owners always reach every app{creator ? `, and ${creator.username} created this one` : ''}. Tick who else should see it. What they can do there depends on their role.
        </CardDescription>
        <CardAction><Button size="sm" onClick={save} disabled={busy || !changed}>{busy ? 'Saving…' : 'Save'}</Button></CardAction>
      </CardHeader>
      <ErrorAlert className="mx-6 mt-4">{error}</ErrorAlert>
      {members === null ? <div className="px-6 py-6 text-sm text-muted-foreground">Loading…</div>
        : others.length === 0 ? <Empty icon={Users} title="Nobody else to add yet">Invite teammates from Admin, Members.</Empty>
          : (
            <ul className="divide-y">
              {others.map(m => (
                <li key={m.id}>
                  <label className="flex cursor-pointer items-center gap-3 px-6 py-3 hover:bg-muted/60">
                    <Checkbox checked={selected.includes(m.id)} onCheckedChange={() => toggle(m.id)} />
                    <span className="flex-1"><span className="font-medium">{m.username}</span> <span className="text-xs text-muted-foreground">{m.email}</span></span>
                    <RoleBadge role={m.role} />
                  </label>
                  {selected.includes(m.id) && m.role === 'developer' && (
                    <div className="px-6 pb-3 pl-14">
                      <Input value={rules[m.id] || ''} onChange={e => setRules(r => ({ ...r, [m.id]: e.target.value }))}
                        placeholder={`Branches ${m.username} may deploy, e.g. ${m.username}/*, hotfix  (empty: any except production)`}
                        className="h-8 font-mono text-xs" aria-label={`Branch rules for ${m.username}`} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
    </Card>
  )
}
