// Public status page for one app: /status/<app>. Only works when the owner turned it on in the app's alert
// settings; otherwise the API answers 404 and this page says so. Shows no logs, variables or commits.
import { useState, useEffect } from 'react'
import { useRouter } from 'next/router'
import Head from 'next/head'
import api from '../../lib/api'
import { formatDate } from '../../lib/utils'

const LABEL = {
  up: { text: 'All systems operational', color: '#1a9d5a' },
  degraded: { text: 'Recovered from a recent problem', color: '#d98a00' },
  down: { text: 'Currently having problems', color: '#c0392b' },
}
const DEPLOY = { succeeded: 'Deployed', failed: 'Failed', rolled_back: 'Rolled back', in_progress: 'In progress', unknown: 'Unknown' }

export default function PublicStatusPage() {
  const router = useRouter()
  const repo = router.isReady ? (typeof router.query.repoName === 'string' ? router.query.repoName : '') : ''
  const [data, setData] = useState(null)
  const [state, setState] = useState('loading')

  useEffect(() => {
    if (!router.isReady || !repo) return
    api.getPublicStatus(repo)
      .then(d => { setData(d); setState('ok') })
      .catch(e => setState(e.status === 404 ? 'private' : 'error'))
  }, [router.isReady, repo])

  const label = data ? LABEL[data.status] || LABEL.up : null

  return (
    <>
      <Head>
        <title>{repo ? `${repo} status` : 'Status'} — Sentinel</title>
        {/* This page does not use Layout, which is what normally loads the dashboard styles */}
        <link rel="stylesheet" href={`${process.env.NEXT_PUBLIC_BASE_PATH || ''}/styles/globals.css`} />
      </Head>
      <main style={{ maxWidth: 640, margin: '0 auto', padding: 'var(--space-4, 24px)' }}>
        <h1 style={{ marginBottom: 4 }}>{repo || 'Status'}</h1>

        {state === 'loading' && <p className="text-muted">Loading…</p>}
        {state === 'private' && <p>There is no public status page for this app.</p>}
        {state === 'error' && <p>The status could not be loaded. Try again in a moment.</p>}

        {state === 'ok' && data && (
          <>
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-body">
                <strong style={{ color: label.color, fontSize: 20 }}>{label.text}</strong>
                <p className="text-xs text-muted" style={{ margin: '4px 0 0' }}>
                  {data.incidents_30d} incident(s) in the last 30 days · updated {formatDate(data.generated_at)}
                </p>
              </div>
            </div>

            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-header"><h3 className="card-title">Recent incidents</h3></div>
              <div className="card-body">
                {data.incidents.length === 0 ? <p className="text-muted">No incidents recorded.</p> : data.incidents.map((i, n) => (
                  <div key={n} style={{ padding: '6px 0', borderTop: n ? '1px solid var(--border)' : 'none' }}>
                    <div className="text-sm">{i.summary} {i.recovered ? 'It was recovered automatically.' : 'It needed attention.'}</div>
                    <div className="text-xs text-muted">{formatDate(i.at)}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="card">
              <div className="card-header"><h3 className="card-title">Recent deployments</h3></div>
              <div className="card-body">
                {data.recent_deployments.length === 0 ? <p className="text-muted">No deployments yet.</p> : data.recent_deployments.map((d, n) => (
                  <div key={n} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderTop: n ? '1px solid var(--border)' : 'none' }}>
                    <span className="text-sm">{DEPLOY[d.state] || d.state}</span>
                    <span className="text-xs text-muted">{formatDate(d.at)}</span>
                  </div>
                ))}
              </div>
            </div>
            <p className="text-xs text-muted" style={{ marginTop: 12 }}>This page shows incidents Sentinel recorded. It does not measure uptime percentage.</p>
          </>
        )}
      </main>
    </>
  )
}
