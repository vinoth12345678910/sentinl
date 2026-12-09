// Projects: groups of apps. Data: GET /projects.
import { useState, useEffect } from 'react'
import Link from 'next/link'
import { FolderKanban, ChevronRight } from 'lucide-react'
import AppShell from '@/components/shell/AppShell'
import { PageHeader, PageLoading, Empty } from '@/components/shell/parts'
import { Card } from '@/components/ui/card'
import api from '@/lib/api'
import { useGuard } from '@/lib/AuthContext'

export default function ProjectsPage() {
  useGuard()
  const [projects, setProjects] = useState(null)

  useEffect(() => {
    api.listProjects().then(d => setProjects(Array.isArray(d) ? d : [])).catch(() => setProjects([]))
  }, [])

  if (!projects) return <AppShell title="Projects"><PageLoading /></AppShell>

  return (
    <AppShell title="Projects">
      <PageHeader title="Projects" description="Apps grouped by project." />
      <Card className="gap-0 py-0">
        {projects.length === 0 ? (
          <Empty icon={FolderKanban} title="No projects yet">Projects appear here once apps are grouped into them.</Empty>
        ) : (
          <ul className="divide-y">
            {projects.map(p => {
              const n = p.app_count ?? p.apps?.length ?? 0
              return (
                <li key={p.id || p.name}>
                  <Link href={`/dashboard/projects/${encodeURIComponent(p.id || p.name)}`} className="group flex items-center gap-4 px-6 py-4 hover:bg-muted/60">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground"><FolderKanban className="size-5" /></div>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{p.name}</div>
                      {p.description && <div className="truncate text-xs text-muted-foreground">{p.description}</div>}
                    </div>
                    <span className="text-sm text-muted-foreground">{n} app{n === 1 ? '' : 's'}</span>
                    <ChevronRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
      </Card>
    </AppShell>
  )
}
