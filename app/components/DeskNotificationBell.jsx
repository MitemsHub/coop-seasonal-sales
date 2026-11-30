'use client'

// app/components/DeskNotificationBell.jsx
// The inbox the admin and vendor desks were missing.
//
// Both desks only ever received toasts: a notification shown for eight seconds
// and then gone for good, even though it is sitting in the notifications table.
// This is the member bell's behaviour — unread count, a panel, mark-as-read —
// wired to the desk endpoint, which decides who you are from your own session
// cookie rather than from the audience we ask for.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Bell, BellRing, CheckCheck, X } from 'lucide-react'
import Button from './ui/Button'
import Skeleton from './ui/Skeleton'

const POLL_MS = 45_000

function timeAgo(iso) {
  try {
    const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
    if (s < 60) return 'just now'
    const m = Math.floor(s / 60)
    if (m < 60) return `${m}m ago`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h ago`
    const d = Math.floor(h / 24)
    if (d < 7) return `${d}d ago`
    return new Date(iso).toLocaleDateString('en-GB', { month: 'short', day: 'numeric' })
  } catch {
    return ''
  }
}

export default function DeskNotificationBell({ audience }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState([])
  const [unread, setUnread] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [pulse, setPulse] = useState(0)
  const wrapRef = useRef(null)
  const openRef = useRef(false)
  const seenRef = useRef(null)

  const load = useCallback(async () => {
    if (!audience) return
    try {
      const res = await fetch(`/api/notifications?audience=${encodeURIComponent(audience)}&limit=20`, {
        cache: 'no-store',
      })
      if (!res.ok) return
      const json = await res.json().catch(() => null)
      if (!json?.ok) return
      const list = json.notifications || []
      const newest = list.reduce((max, n) => Math.max(max, Number(n.id) || 0), 0) || null
      const prev = seenRef.current
      seenRef.current = newest
      setItems(list)
      setUnread(Number(json.unread) || 0)
      // A fresh inbox item reaches the bell the moment it lands, so the desk
      // sees the count move rather than waiting for the open.
      if (prev !== null && newest !== null && newest > prev && !openRef.current) {
        setPulse((p) => (p === 2 ? 0 : p + 1))
      }
    } catch {
      // Best-effort — the header must never break because of the bell.
    } finally {
      setLoading(false)
    }
  }, [audience])

  useEffect(() => {
    setLoading(true)
    seenRef.current = null
    load()
    const timer = setInterval(load, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  useEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const markAllRead = async () => {
    if (!unread) return
    setBusy(true)
    try {
      const res = await fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audience, all: true }),
      })
      if (res.ok) {
        setItems((prev) => prev.map((n) => ({ ...n, read_at: n.read_at || new Date().toISOString() })))
        setUnread(0)
      }
    } finally {
      setBusy(false)
    }
  }

  const openItem = async (n) => {
    if (!n.read_at) {
      setItems((prev) => prev.map((row) => (row.id === n.id ? { ...row, read_at: new Date().toISOString() } : row)))
      setUnread((u) => Math.max(0, u - 1))
      fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audience, ids: [n.id] }),
      }).catch(() => null)
    }
    if (n.href) {
      setOpen(false)
      router.push(n.href)
    }
  }

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next) load()
        }}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={unread > 0 ? `Notifications (${unread} unread)` : 'Notifications'}
        title={unread > 0 ? `${unread} unread notification${unread === 1 ? '' : 's'}` : 'Notifications'}
        className={[
          'relative inline-flex h-9 w-9 items-center justify-center rounded-lg transition-colors',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
          open ? 'bg-brand-subtle text-brand' : 'text-muted hover:bg-subtle hover:text-fg',
        ].join(' ')}
      >
        <Bell className="h-4.5 w-4.5" strokeWidth={2} aria-hidden="true" />
        {unread > 0 && (
          <span
            key={pulse}
            className="absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold leading-none text-white"
          >
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Notifications"
          className="fixed inset-x-3 top-14 z-50 overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80"
        >
          <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <div className="min-w-0">
              <h2 className="truncate font-display text-sm font-semibold tracking-tight text-fg">Notifications</h2>
              <p className="truncate text-chips text-muted">
                {unread > 0 ? `${unread} unread update${unread === 1 ? '' : 's'}` : 'Your desk inbox'}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {unread > 0 && (
                <Button variant="ghost" size="sm" leftIcon={CheckCheck} onClick={markAllRead} disabled={busy}>
                  Mark all read
                </Button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close notifications"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-subtle hover:text-fg"
              >
                <X className="h-4 w-4" strokeWidth={2} />
              </button>
            </div>
          </div>

          <div className="max-h-[60vh] overflow-y-auto p-2">
            {loading ? (
              <div className="space-y-2 p-1">
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-14 rounded-xl" />
                ))}
              </div>
            ) : items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <BellRing className="h-8 w-8 text-muted/60" strokeWidth={1.5} />
                <p className="text-sm font-medium text-fg">Nothing yet</p>
                <p className="max-w-xs text-chips text-muted">
                  Orders waiting for approval and stand messages land here as well as in a toast.
                </p>
              </div>
            ) : (
              <ul className="space-y-1.5">
                {items.map((n) => (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => openItem(n)}
                      className={`flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors ${
                        n.read_at
                          ? 'border-line-subtle bg-subtle/30'
                          : 'border-brand/25 bg-brand-subtle/40 hover:bg-brand-subtle/70'
                      }`}
                    >
                      <span
                        className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${
                          n.read_at ? 'bg-subtle text-muted' : 'bg-brand-subtle text-brand'
                        }`}
                      >
                        <Bell className="h-4 w-4" strokeWidth={2} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2">
                          <span className="text-sm font-semibold text-fg">{n.title}</span>
                          {!n.read_at && <span className="h-1.5 w-1.5 rounded-full bg-brand" aria-label="Unread" />}
                        </span>
                        {n.body ? <span className="mt-0.5 block text-chips text-muted">{n.body}</span> : null}
                        <span className="mt-1 block text-chips text-subtext">{timeAgo(n.created_at)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
