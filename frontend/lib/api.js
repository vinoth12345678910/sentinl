const API_BASE = process.env.NEXT_PUBLIC_API_URL || ''

class ApiClient {
  constructor() {
    this.token = null
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('sentinel_token')
        if (stored) this.token = stored
      } catch (e) {}
    }
  }

  setToken(token) { this.token = token; try { localStorage.setItem('sentinel_token', token) } catch (e) {} }
  clearToken() { this.token = null; try { localStorage.removeItem('sentinel_token') } catch (e) {} }

  getHeaders() {
    const h = { 'Content-Type': 'application/json' }
    if (this.token) h['Authorization'] = `Bearer ${this.token}`
    return h
  }

  async request(method, path, body) {
    const opts = { method, headers: this.getHeaders(), credentials: 'include' }
    if (body !== undefined) opts.body = JSON.stringify(body)
    let res = await fetch(`${API_BASE}${path}`, opts)
    if (res.status === 401 && path !== '/auth/refresh') {
      const ok = await this.refreshToken()
      if (!ok) { this.clearToken(); return null }
      opts.headers['Authorization'] = `Bearer ${this.token}`
      if (body !== undefined) opts.body = JSON.stringify(body)
      res = await fetch(`${API_BASE}${path}`, opts)
    }
    if (!res.ok) {
      let data; try { data = await res.json() } catch (e) { data = null }
      const err = new Error(data?.message || `Request failed (${res.status})`)
      err.status = res.status; throw err
    }
    return res.status === 204 ? null : res.json()
  }

  get(path, params) {
    let url = path
    if (params) {
      const qs = Object.entries(params).filter(([,v]) => v != null).map(([k,v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      if (qs) url += `?${qs}`
    }
    return this.request('GET', url)
  }

  post(path, body) { return this.request('POST', path, body) }

  // Download a file from the API (sends the sign-in token, which a plain link cannot).
  async download(path, params, fallbackName) {
    let url = path
    if (params) {
      const qs = Object.entries(params).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      if (qs) url += `?${qs}`
    }
    let res = await fetch(`${API_BASE}${url}`, { headers: this.getHeaders(), credentials: 'include' })
    if (res.status === 401 && await this.refreshToken()) res = await fetch(`${API_BASE}${url}`, { headers: this.getHeaders(), credentials: 'include' })
    if (!res.ok) { let m; try { m = (await res.json()).message } catch (e) {} throw new Error(m || `Download failed (${res.status})`) }
    const blob = await res.blob()
    const name = (/filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '') || [])[1] || fallbackName
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob); a.download = name
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }
  put(path, body) { return this.request('PUT', path, body) }
  patch(path, body) { return this.request('PATCH', path, body) }
  delete(path) { return this.request('DELETE', path) }

  login(username, password) { return this.post('/auth/login', { username, password }) }
  // `invite` is the token from an invite link (everyone except the very first user needs one)
  register(username, email, password, invite) { return this.post('/auth/register', invite ? { username, email, password, invite } : { username, email, password }) }
  getSignupStatus() { return this.get('/auth/signup-status') }

  // ---- Deploy strategy and canary rollouts ----
  getCanary(name) { return this.get(`/apps/${encodeURIComponent(name)}/canary`) }
  setStrategy(name, data) { return this.put(`/apps/${encodeURIComponent(name)}/strategy`, data) }
  promoteCanary(name) { return this.post(`/apps/${encodeURIComponent(name)}/canary/promote`) }
  abortCanary(name, reason) { return this.post(`/apps/${encodeURIComponent(name)}/canary/abort`, reason ? { reason } : {}) }
  switchBlueGreen(name, to) { return this.post(`/apps/${encodeURIComponent(name)}/bluegreen/switch`, { to }) }

  // ---- Roles, organization, members, invites ----
  getOrg() { return this.get('/orgs/me') }
  renameOrg(name) { return this.patch('/orgs/me', { name }) }
  listMembers() { return this.get('/members') }
  updateMemberRole(id, role) { return this.patch(`/members/${encodeURIComponent(id)}`, { role }) }
  removeMember(id) { return this.delete(`/members/${encodeURIComponent(id)}`) }
  listInvites() { return this.get('/invites') }
  createInvite(data) { return this.post('/invites', data) }
  revokeInvite(id) { return this.delete(`/invites/${encodeURIComponent(id)}`) }
  describeInvite(token) { return this.get(`/invites/${encodeURIComponent(token)}`) }
  getAppAccess(name) { return this.get(`/apps/${encodeURIComponent(name)}/access`) }
  // branches (optional): { "<member id>": ["alice/*", "hotfix"] }. Omitted = keep each member's current rules.
  setAppAccess(name, userIds, branches) { return this.put(`/apps/${encodeURIComponent(name)}/access`, { user_ids: userIds, ...(branches ? { branches } : {}) }) }
  setOrgMode(mode) { return this.patch('/orgs/me', { mode }) }

  // ---- Domain: base domain, Cloudflare, custom domains ----
  // ---- Central account ----
  getCentralPublic() { return this.get('/central/public') }
  getCentralStatus() { return this.get('/central/status') }
  startCentralLink(body) { return this.post('/central/link/start', body || {}) }
  pollCentralLink() { return this.post('/central/link/poll') }
  unlinkCentral() { return this.delete('/central') }
  connectCentralAccount() { return this.post('/central/connect') }
  disconnectCentralAccount() { return this.delete('/central/connect') }
  centralStartUrl() { return `${API_BASE}/central/start` }
  getDomainSettings() { return this.get('/settings/domain') }
  setBaseDomain(baseDomain) { return this.put('/settings/domain', { base_domain: baseDomain }) }
  connectCloudflare(apiToken, baseDomain) { return this.post('/settings/cloudflare', { api_token: apiToken, base_domain: baseDomain }) }
  syncCloudflare() { return this.post('/settings/cloudflare/sync') }
  disconnectCloudflare(cleanup) { return this.delete(`/settings/cloudflare${cleanup ? '?cleanup=1' : ''}`) }
  addDomain(name, domain) { return this.post(`/apps/${encodeURIComponent(name)}/domains`, { domain }) }
  verifyDomain(name, domain) { return this.post(`/apps/${encodeURIComponent(name)}/domains/${encodeURIComponent(domain)}/verify`) }
  removeDomain(name, domain) { return this.delete(`/apps/${encodeURIComponent(name)}/domains/${encodeURIComponent(domain)}`) }

  // ---- Team model: protected production, approvals, forks ----
  getProtection(name) { return this.get(`/apps/${encodeURIComponent(name)}/protection`) }
  setProtection(name, data) { return this.put(`/apps/${encodeURIComponent(name)}/protection`, data) }
  listRequests(name) { return this.get(`/apps/${encodeURIComponent(name)}/requests`) }
  approveRequest(name, id) { return this.post(`/apps/${encodeURIComponent(name)}/deployments/${encodeURIComponent(id)}/approve`) }
  rejectRequest(name, id, reason) { return this.post(`/apps/${encodeURIComponent(name)}/deployments/${encodeURIComponent(id)}/reject`, reason ? { reason } : {}) }
  listSources(name) { return this.get(`/apps/${encodeURIComponent(name)}/sources`) }
  addSource(name, fullName) { return this.post(`/apps/${encodeURIComponent(name)}/sources`, { full_name: fullName }) }
  removeSource(name, id) { return this.delete(`/apps/${encodeURIComponent(name)}/sources/${encodeURIComponent(id)}`) }

  async refreshToken() {
    try {
      const data = await this.post('/auth/refresh')
      if (data?.accessToken) { this.setToken(data.accessToken); return true }
      return false
    } catch (e) { return false }
  }

  logout() { return this.post('/auth/logout') }
  getMe() { return this.get('/users/me') }
  listApps() { return this.get('/apps') }
  getApp(name) { return this.get(`/apps/${encodeURIComponent(name)}`) }
  updateAppConfig(name, data) { return this.post(`/apps/${encodeURIComponent(name)}/config`, data) }
  patchApp(name, data) { return this.patch(`/apps/${encodeURIComponent(name)}`, data) }
  rollbackToDeployment(name, depId) { return this.post(`/apps/${encodeURIComponent(name)}/deployments/${encodeURIComponent(depId)}/rollback`) }
  deleteApp(name) { return this.delete(`/apps/${encodeURIComponent(name)}`) }
  updateAppDomain(name, domain) { return this.patch(`/apps/${encodeURIComponent(name)}/domain`, { domain }) }
  listCustomDomains(name) { return this.get(`/apps/${encodeURIComponent(name)}/custom-domains`) }
  addCustomDomain(name, domain) { return this.post(`/apps/${encodeURIComponent(name)}/custom-domains/${encodeURIComponent(domain)}`) }
  removeCustomDomain(name, domain) { return this.delete(`/apps/${encodeURIComponent(name)}/custom-domains/${encodeURIComponent(domain)}`) }
  listPreviews(name) { return this.get(`/apps/${encodeURIComponent(name)}/previews`) }
  enablePreview(name, branch) { return this.put(`/apps/${encodeURIComponent(name)}/previews/${encodeURIComponent(branch)}`) }
  disablePreview(name, branch) { return this.delete(`/apps/${encodeURIComponent(name)}/previews/${encodeURIComponent(branch)}`) }
  listAppDeployments(name) { return this.get(`/apps/${encodeURIComponent(name)}/deployments`) }
  getDeployment(id) { return this.get(`/deployments/${encodeURIComponent(id)}`) }
  listDeployments(params) { return this.get('/deployments', params) }
  triggerDeploy(name, data) { return this.post(`/apps/${encodeURIComponent(name)}/deploy`, data) }
  listEnvVars(name) { return this.get(`/apps/${encodeURIComponent(name)}/env`) }
  // scope (optional): 'production' | 'preview' | 'all'. Omitted = the server's default for this person and mode.
  setEnvVar(name, key, value, scope) { return this.post(`/apps/${encodeURIComponent(name)}/env`, { key, value, ...(scope ? { scope } : {}) }) }
  deleteEnvVar(name, key) { return this.delete(`/apps/${encodeURIComponent(name)}/env/${encodeURIComponent(key)}`) }
  getDeploymentLogs(id) { return this.get(`/deployments/${encodeURIComponent(id)}/logs`) }
  listProjects() { return this.get('/projects') }
  getProject(id) { return this.get(`/projects/${encodeURIComponent(id)}`) }
  createProject(data) { return this.post('/projects', data) }
  getHealth() { return this.get('/health') }
  getSettings() { return this.get('/settings') }
  updateSettings(data) { return this.patch('/settings', data) }
  listTeams() { return this.get('/teams') }
  getTeam(id) { return this.get(`/teams/${encodeURIComponent(id)}`) }
  createTeam(data) { return this.post('/teams', data) }
  addTeamMember(teamId, data) { return this.post(`/teams/${encodeURIComponent(teamId)}/members`, data) }
  removeTeamMember(teamId, userId) { return this.delete(`/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`) }
  listTeamProjects(teamId) { return this.get(`/teams/${encodeURIComponent(teamId)}/projects`) }
  addTeamProject(teamId, data) { return this.post(`/teams/${encodeURIComponent(teamId)}/projects`, data) }
  removeTeamProject(teamId, projId) { return this.delete(`/teams/${encodeURIComponent(teamId)}/projects/${encodeURIComponent(projId)}`) }
  getMonitoring() { return this.get('/monitoring') }
  getServerMetrics() { return this.get('/monitoring/health') }
  getAlerts() { return this.get('/monitoring/alerts') }
  createAlert(data) { return this.post('/monitoring/alerts', data) }
  updateAlert(id, data) { return this.patch(`/monitoring/alerts/${encodeURIComponent(id)}`, data) }
  deleteAlert(id) { return this.delete(`/monitoring/alerts/${encodeURIComponent(id)}`) }
  getAuditLog(params) { return this.get('/audit-log', params) }
  getTrail(params) { return this.get('/trail', params) }
  exportTrail(params, format) { return this.download('/trail/export', { ...params, format }, `sentinel-trail.${format}`) }
  getKeys() { return this.get('/keys') }
  getOverview() { return this.get('/overview') }
  getAdminOverview() { return this.get('/overview/admin') }
  runScan() { return this.post('/audit-scan') }
  getLatestScan() { return this.get('/audit-scan/latest') }
  getScanHistory() { return this.get('/audit-scan/history') }
  getNodeLogs(params) { return this.get('/nodelogs', params) }
  getNodeLogSummary() { return this.get('/nodelogs/summary') }
  collectNodeLogs() { return this.post('/nodelogs/collect') }
  getTunnel(name) { return this.get(`/apps/${encodeURIComponent(name)}/tunnel`) }
  setTunnel(name, body) { return this.post(`/apps/${encodeURIComponent(name)}/tunnel`, body) }
  rotateKeys() { return this.post('/keys/rotate', { confirm: true }) }
  listUsers(params) { return this.get('/users', params) }
  updateUser(id, data) { return this.patch(`/users/${encodeURIComponent(id)}`, data) }
  deleteUser(id) { return this.delete(`/users/${encodeURIComponent(id)}`) }
  getGithubRepos() { return this.get('/github/repos') }
  importGithubRepo(data) { return this.post('/apps/import', data) }
  getGithubStatus() { return this.get('/github/status') }
  startGithubDevice() { return this.post('/github/device/start') }
  pollGithubDevice(session) { return this.post('/github/device/poll', { session }) }
  setGithubClientId(clientId) { return this.put('/settings/github', { client_id: clientId }) }
  ensureWebhook(name) { return this.post(`/apps/${encodeURIComponent(name)}/webhook`) }
  disconnectGithub() { return this.post('/auth/github/disconnect') }

  // ---- Safe rollout, Pre-flight Guard, Flight Recorder, alerts, security add-ons ----
  getVersions(name) { return this.get(`/apps/${encodeURIComponent(name)}/versions`) }
  createRollbackToken(name, depId) { return this.post(`/apps/${encodeURIComponent(name)}/deployments/${encodeURIComponent(depId)}/rollback-token`) }
  // Public (no login): the rollback link page. GET only describes; POST performs the rollback.
  describeRollbackLink(token) { return this.get(`/rollback-links/${encodeURIComponent(token)}`) }
  performRollbackLink(token) { return this.post(`/rollback-links/${encodeURIComponent(token)}`) }
  getPreflight(name, depId) { return this.get(`/apps/${encodeURIComponent(name)}/preflight/${encodeURIComponent(depId)}`) }
  runPreflight(name) { return this.post(`/apps/${encodeURIComponent(name)}/preflight`) }
  getRuntimeLogs(name, tail) { return this.get(`/apps/${encodeURIComponent(name)}/logs`, { tail }) }
  listAutopsies(name) { return this.get(`/apps/${encodeURIComponent(name)}/autopsies`) }
  getAutopsy(id) { return this.get(`/autopsies/${encodeURIComponent(id)}`) }
  explainAutopsy(id) { return this.post(`/autopsies/${encodeURIComponent(id)}/explain`) }
  getAlertSettings(name) { return this.get(`/apps/${encodeURIComponent(name)}/alerts`) }
  saveAlertSettings(name, data) { return this.put(`/apps/${encodeURIComponent(name)}/alerts`, data) }
  sendTestAlert(name) { return this.post(`/apps/${encodeURIComponent(name)}/alerts/test`) }
  getPublicStatus(name) { return this.get(`/status/${encodeURIComponent(name)}`) }
  getQuarantine(name) { return this.get(`/apps/${encodeURIComponent(name)}/quarantine`) }
  quarantineApp(name, reason) { return this.post(`/apps/${encodeURIComponent(name)}/quarantine`, reason ? { reason } : {}) }
  releaseQuarantine(name) { return this.post(`/apps/${encodeURIComponent(name)}/quarantine/release`) }
  startChaosDrill(name) { return this.post(`/apps/${encodeURIComponent(name)}/chaos`, { confirm: true }) }
  getChaosDrill(name, id) { return this.get(`/apps/${encodeURIComponent(name)}/chaos/${encodeURIComponent(id)}`) }
  verifyAuditLog(head) { return this.get('/audit-log/verify', { head }) }

  // The evidence bundle needs the Authorization header, so a plain <a href> cannot download it.
  async downloadQuarantineEvidence(name) {
    const res = await fetch(`${API_BASE}/apps/${encodeURIComponent(name)}/quarantine/evidence`, { headers: this.getHeaders(), credentials: 'include' })
    if (!res.ok) throw new Error(`Could not download the evidence (${res.status})`)
    const url = URL.createObjectURL(await res.blob())
    const a = document.createElement('a')
    a.href = url
    a.download = `quarantine-${name}.tar.gz`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }
}

const api = new ApiClient()
export default api
export { ApiClient }
