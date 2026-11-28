import { useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { SourceLink } from '../components/common'

// ---------- Login (standalone page, /login) ----------

export function LoginPage() {
  const { login, message } = useAuth()
  const navigate = useNavigate()
  const [handle, setHandle] = useState('')
  const [password, setPassword] = useState('')
  return (
    <div className="auth">
      <h1>topics</h1>
      <h2>log in</h2>
      {message && <div className="message">{message}</div>}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void login(handle, password)
        }}
      >
        <input
          placeholder="handle (your name, or your full handle)"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          autoComplete="username"
        />
        <input
          placeholder="password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
        />
        <button type="submit">log in</button>
      </form>
      <button type="button" className="secondary" onClick={() => navigate('/register')}>
        need an account? register
      </button>
      <p className="source-note"><SourceLink /></p>
    </div>
  )
}
