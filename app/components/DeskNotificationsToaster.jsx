'use client'

// app/components/DeskNotificationsToaster.jsx
// Turns the desk's notification inbox into toasts.
//
// Mounted in the admin and vendor shells, it polls their own inbox and shows
// anything newer than the last id it saw. The first poll baselines silently —
// opening the console in the morning must not replay yesterday's queue as a
// wall of toasts — and the last seen id is kept per audience so a reload does
// not repeat what was already shown.
import { useEffect, useRef } from 'react'
import { useToast } from './ui/Toast'

const POLL_MS = 25_000

export default function DeskNotificationsToaster({ audience }) {
  const toast = useToast()
  const seenRef = useRef(null)

  useEffect(() => {
    if (!audience) return
    const storageKey = `deskSeen:${audience}`
    if (seenRef.current == null) {
      const stored = Number(globalThis?.localStorage?.getItem(storageKey) || 0)
      seenRef.current = Number.isFinite(stored) && stored > 0 ? stored : null
    }

    let stopped = false
    const load = async () => {
      try {
        const res = await fetch(`/api/notifications?audience=${encodeURIComponent(audience)}&limit=12`, {
          cache: 'no-store',
        })
        if (!res.ok) return
        const json = await res.json().catch(() => null)
        if (!json?.ok || stopped) return
        const list = json.notifications || []
        const newest = list.reduce((max, n) => Math.max(max, Number(n.id) || 0), 0) || null
        const prev = seenRef.current

        if (prev == null) {
          seenRef.current = newest
        } else if (newest && newest > prev) {
          const fresh = list
            .filter((n) => Number(n.id) > prev)
            .sort((a, b) => Number(a.id) - Number(b.id))
          for (const n of fresh) {
            toast(n.body ? `${n.title} — ${n.body}` : n.title, { tone: 'info', duration: 8000 })
          }
          seenRef.current = newest
        }
        if (seenRef.current) {
          try {
            globalThis.localStorage.setItem(storageKey, String(seenRef.current))
          } catch {
            // Private mode / storage full — toasts still work for this session.
          }
        }
      } catch {
        // A notification must never break the page it appears on.
      }
    }

    load()
    const timer = setInterval(load, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stopped = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [audience, toast])

  return null
}
