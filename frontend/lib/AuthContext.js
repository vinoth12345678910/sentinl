import { useState, useEffect, useCallback, createContext, useContext } from 'react'
import { useRouter } from 'next/router'
import api from '../lib/api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  // What this person may do, from GET /orgs/me: { org, user: {role}, permissions: [...], apps: { name: [...] } }.
  // The SERVER enforces every permission; this only decides which buttons to show.
  const [access, setAccess] = useState(null)
  const [loading, setLoading] = useState(true)
  const router = useRouter()

  const loadAccess = useCallback(() => {
    return api.getOrg().then(a => { setAccess(a || null); return a }).catch(() => { setAccess(null); return null })
  }, [])

  useEffect(() => {
    const finish = (d) => {
      if (!d) return null
      setUser(d)
      return loadAccess()
    }
    const token = api.token
    if (token) {
      api.getMe()
        .then(data => finish(data))
        .catch(() => api.refreshToken().then(ok => {
          if (ok) return api.getMe().then(d => finish(d))
        }))
        .finally(() => setLoading(false))
    } else {
      api.refreshToken().then(ok => {
        if (ok) return api.getMe().then(d => finish(d))
      }).finally(() => setLoading(false))
    }
  }, [loadAccess])

  const login = async (username, password) => {
    const data = await api.login(username, password)
    if (data?.accessToken) {
      api.setToken(data.accessToken)
      setUser(data.user || { username, name: username })
      await loadAccess()
      return true
    }
    return false
  }

  const register = async (username, email, password, invite) => {
    const data = await api.register(username, email, password, invite)
    if (data?.accessToken) {
      api.setToken(data.accessToken)
      setUser(data.user || { username, name: username, email })
      await loadAccess()
      return true
    }
    return false
  }

  const logout = async () => {
    try { await api.logout() } catch (e) {}
    api.clearToken()
    setUser(null)
    setAccess(null)
    router.push('/login')
  }

  const role = access?.user?.role || null

  // can('app.deploy', 'my-app')  -> may I deploy that app?     can('members.manage') -> may I manage people?
  const can = useCallback((permission, app) => {
    if (!access) return false
    if (app) return !!(access.apps && access.apps[app] && access.apps[app].includes(permission))
    return Array.isArray(access.permissions) && access.permissions.includes(permission)
  }, [access])

  return (
    <AuthContext.Provider value={{ user, loading, login, register, logout, access, role, org: access?.org || null, mode: access?.mode || 'solo', can, refreshAccess: loadAccess }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

// useCan() -> can(permission, app?). Hides what a role cannot use; the server still refuses it.
export function useCan() {
  return useAuth().can
}

export function useGuard() {
  const { user, loading } = useAuth()
  const router = useRouter()

  useEffect(() => {
    if (!loading && !user && router.pathname !== '/login') {
      router.push('/login')
    }
  }, [user, loading, router])

  return { user, loading }
}
