import { useState, useEffect } from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import Head from 'next/head'
import { motion, AnimatePresence } from 'framer-motion'
import { ArrowRight, ArrowLeft, Check } from 'lucide-react'
import { useAuth } from '../lib/AuthContext'
import api from '../lib/api'
import { Logo, ease } from '../components/landing/kit'

function Field({ label, ...props }) {
  return (
    <label className="block">
      <span className="label-mono text-ink-2">{label}</span>
      <input
        {...props}
        className="mt-2 w-full rounded-xl border-2 border-ink bg-card px-4 py-3.5 text-[16px] text-ink placeholder:text-mute/70 outline-none transition-shadow focus:border-signal focus:shadow-[4px_4px_0_0_#FF4F00]"
      />
    </label>
  )
}

const CHECKS = ['Pre-flight guard armed', 'Flight recorder on', 'Auto-rollback ready', 'Alerts wired to your team']

export default function LoginPage() {
  const [tab, setTab] = useState('login')
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const { login, register } = useAuth()
  const router = useRouter()
  // Only the very first account can be created here. Everyone else joins through an invite link from the owner.
  const [signupOpen, setSignupOpen] = useState(true)
  const [central, setCentral] = useState(false)
  useEffect(() => {
    api.getCentralPublic().then(c => setCentral(!!(c && c.linked))).catch(() => {})
    const m = new URLSearchParams(window.location.search).get('central')
    if (m) setError(m)
  }, [])
  useEffect(() => {
    api.getSignupStatus().then(s => { if (s && s.open === false) setSignupOpen(false) }).catch(() => {})
  }, [])

  const handleLogin = async (e) => {
    e.preventDefault()
    setError('')
    if (!username || !password) { setError('Please fill in all fields.'); return }
    setLoading(true)
    try {
      const ok = await login(username, password)
      if (ok) router.push('/dashboard')
      else setError('Invalid credentials.')
    } catch (err) {
      setError(err.message || 'Login failed.')
    } finally { setLoading(false) }
  }

  const handleRegister = async (e) => {
    e.preventDefault()
    setError('')
    if (!signupOpen) { setError('Sign-up is by invitation. Ask the owner of your organization for an invite link.'); return }
    if (!username || !email || !password || !confirm) { setError('Please fill in all fields.'); return }
    if (password !== confirm) { setError('Passwords do not match.'); return }
    if (password.length < 8) { setError('Password must be at least 8 characters.'); return } // the server's rule too
    setLoading(true)
    try {
      const ok = await register(username, email, password)
      if (ok) router.push('/dashboard')
      else setError('Registration failed.')
    } catch (err) {
      setError(err.message || 'Registration failed.')
    } finally { setLoading(false) }
  }

  const isLogin = tab === 'login'

  return (
    <>
      <Head>
        <title>{isLogin ? 'Sign in' : 'Create account'} · Sentinel</title>
      </Head>
      <div className="min-h-screen grid lg:grid-cols-[1.05fr_1fr] bg-paper text-ink">
        {/* Left: brand panel */}
        <aside className="relative hidden lg:flex flex-col justify-between ink-grid text-paper p-12 overflow-hidden">
          <Link href="/" aria-label="Sentinel home"><Logo dark /></Link>

          <div className="relative">
            <div className="label-mono text-paper/50">Tower · pre-flight</div>
            <h1 className="mt-5 font-display font-extrabold tracking-[-0.055em] leading-[0.88] text-[clamp(3.5rem,6vw,6rem)]">
              Welcome back,
              <br />
              <span className="text-signal">captain.</span>
            </h1>
            <ul className="mt-10 space-y-3">
              {CHECKS.map((c, i) => (
                <motion.li
                  key={c}
                  initial={{ opacity: 0, x: -12 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: 0.3 + i * 0.15, duration: 0.5, ease }}
                  className="flex items-center gap-3 font-mono text-[14px] text-paper/85"
                >
                  <span className="grid place-items-center w-6 h-6 rounded-md bg-go"><Check className="w-3.5 h-3.5" strokeWidth={3} /></span>
                  {c}
                </motion.li>
              ))}
            </ul>
          </div>

          {/* radar */}
          <div aria-hidden="true" className="pointer-events-none absolute -right-40 -bottom-40 w-[520px] h-[520px] rounded-full border border-paper/15">
            <div className="absolute inset-[15%] rounded-full border border-paper/10" />
            <div className="absolute inset-[30%] rounded-full border border-paper/10" />
            <div className="absolute inset-[45%] rounded-full border border-paper/10" />
            <div
              className="absolute inset-0 rounded-full animate-radar"
              style={{ background: 'conic-gradient(from 0deg, transparent 0deg, transparent 300deg, rgba(255,79,0,0.35) 360deg)' }}
            />
            <span className="absolute top-[30%] left-[28%] w-2.5 h-2.5 rounded-full bg-signal animate-pulse" />
          </div>

          <div className="relative label-mono text-paper/40">Self-hosted · your server, your rules</div>
        </aside>

        {/* Right: form */}
        <main className="relative flex flex-col paper-grid">
          <div className="flex items-center justify-between p-6 lg:p-10">
            <Link href="/" className="lg:hidden" aria-label="Sentinel home"><Logo /></Link>
            <Link href="/" className="ml-auto inline-flex items-center gap-2 text-[14px] font-semibold text-ink-2 hover:text-signal transition-colors">
              <ArrowLeft className="w-4 h-4" /> Back to home
            </Link>
          </div>

          <div className="flex-1 grid place-items-center px-6 pb-16">
            <div className="w-full max-w-[440px]">
              {/* tabs */}
              <div className="relative grid grid-cols-2 p-1.5 rounded-full border-2 border-ink bg-card shadow-hard-sm">
                {[['login', 'Sign in'], ['register', 'Create account']].map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => { setTab(k); setError('') }}
                    className={`relative z-10 py-2.5 rounded-full text-[14px] font-semibold transition-colors cursor-pointer ${tab === k ? 'text-paper' : 'text-ink-2 hover:text-ink'}`}
                  >
                    {tab === k && (
                      <motion.span layoutId="tab-pill" className="absolute inset-0 -z-10 rounded-full bg-ink" transition={{ type: 'spring', stiffness: 420, damping: 34 }} />
                    )}
                    {label}
                  </button>
                ))}
              </div>

              <h2 className="mt-10 font-display font-extrabold tracking-[-0.045em] leading-[0.95] text-[44px]">
                {isLogin ? 'Sign in to the tower.' : 'Join the flight crew.'}
              </h2>
              <p className="mt-3 text-[16px] text-ink-2">
                {isLogin ? 'Your apps, deploys and black boxes are waiting.' : 'One account, every app on your server.'}
              </p>

              <AnimatePresence>
                {error && (
                  <motion.div
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    role="alert"
                    className="mt-6 flex items-center gap-3 rounded-xl border-2 border-ink bg-signal px-4 py-3 text-[14px] font-semibold text-white"
                  >
                    <span className="font-mono">✕</span> {error}
                  </motion.div>
                )}
              </AnimatePresence>

              <AnimatePresence mode="wait">
                <motion.form
                  key={tab}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  transition={{ duration: 0.25, ease }}
                  onSubmit={isLogin ? handleLogin : handleRegister}
                  className="mt-8 space-y-5"
                >
                  <Field label="Username" type="text" autoComplete="username" placeholder={isLogin ? 'Your username' : 'Choose a username'} value={username} onChange={(e) => setUsername(e.target.value)} />
                  {!isLogin && (
                    <Field label="Email" type="email" autoComplete="email" placeholder="you@company.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                  )}
                  <Field label="Password" type="password" autoComplete={isLogin ? 'current-password' : 'new-password'} placeholder={isLogin ? 'Your password' : 'At least 8 characters'} value={password} onChange={(e) => setPassword(e.target.value)} />
                  {!isLogin && (
                    <Field label="Confirm password" type="password" autoComplete="new-password" placeholder="Type it again" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                  )}
                  <button type="submit" disabled={loading} className="btn-ink w-full justify-center !py-4 text-[16px] disabled:opacity-60 cursor-pointer">
                    {loading ? (isLogin ? 'Signing in…' : 'Creating account…') : (isLogin ? 'Sign in' : 'Create account')}
                    {!loading && <ArrowRight className="w-4 h-4" />}
                  </button>
                </motion.form>
              </AnimatePresence>
              {isLogin && central && (
                <a href={api.centralStartUrl()} className="btn-ink mt-4 w-full justify-center !py-4 text-[16px] cursor-pointer">
                  Sign in with your Sentinel account
                </a>
              )}
              <AnimatePresence>
              </AnimatePresence>
            </div>
          </div>
        </main>
      </div>
    </>
  )
}
