'use client'

// app/admin/exhibition/attendance/page.jsx
// Exhibition Operations → Attendance. What the stands submitted (their
// experience, the raffle item and its photo) and the confirmation that thanks
// them. Confirming is what tells the vendor their entry was received.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { BadgeCheck, Clock3, RefreshCw } from 'lucide-react'
import Button from '../../../components/ui/Button'
import Badge from '../../../components/ui/Badge'
import Skeleton from '../../../components/ui/Skeleton'
import { useToast } from '../../../components/ui/Toast'

const fmtDate = (iso) => {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    })
  } catch {
    return ''
  }
}

export default function AdminAttendancePage() {
  const toast = useToast()
  const [loading, setLoading] = useState(true)
  const [entries, setEntries] = useState([])
  const [err, setErr] = useState('')
  const [tab, setTab] = useState('Pending')
  const [busyId, setBusyId] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setErr('')
    try {
      const res = await fetch('/api/admin/exhibition/attendance', { cache: 'no-store' })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not load attendance entries.')
      setEntries(json.entries || [])
    } catch (e) {
      setErr(e.message || 'Could not load attendance entries.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const counts = useMemo(
    () => ({
      Pending: entries.filter((e) => e.status === 'Pending').length,
      Confirmed: entries.filter((e) => e.status === 'Confirmed').length,
    }),
    [entries]
  )
  const shown = entries.filter((e) => e.status === tab)

  const confirm = async (entry) => {
    setBusyId(entry.id)
    try {
      const res = await fetch('/api/admin/exhibition/attendance', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [entry.id], action: 'confirm' }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not confirm that entry.')
      toast.success(`${entry.vendor_name} confirmed — the stand has been thanked.`)
      await load()
    } catch (e) {
      toast.error(e.message || 'Could not confirm that entry.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-fg sm:text-2xl">
            Attendance
          </h1>
          <p className="mt-1 text-sm text-muted">
            Raffle entries from the stands — their experience of the exhibition and the item they
            are submitting. Confirming thanks the vendor.
          </p>
        </div>
        <Button variant="secondary" leftIcon={RefreshCw} onClick={load} loading={loading}>
          Refresh
        </Button>
      </header>

      {err ? (
        <div className="rounded-xl border border-danger/30 bg-danger-subtle px-3 py-2 text-sm text-danger-fg">
          {err}
        </div>
      ) : null}

      <div className="flex gap-1 rounded-xl border border-line bg-surface p-1">
        {['Pending', 'Confirmed'].map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`flex-1 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
              tab === key ? 'bg-brand text-brand-fg' : 'text-muted hover:bg-subtle hover:text-fg'
            }`}
          >
            {key} ({counts[key]})
          </button>
        ))}
      </div>

      {loading ? (
        <div className="space-y-3">
          {[0, 1].map((i) => <Skeleton key={i} className="h-40 rounded-2xl" />)}
        </div>
      ) : shown.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface p-8 text-center">
          <p className="text-sm font-medium text-fg">
            {tab === 'Pending' ? 'Nothing waiting for confirmation' : 'No confirmed entries yet'}
          </p>
          <p className="mt-1 text-xs text-muted">
            Stands submit their attendance from the vendor portal; entries appear here as they come in.
          </p>
        </div>
      ) : (
        <ul className="space-y-3">
          {shown.map((entry) => (
            <li key={entry.id} className="rounded-2xl border border-line bg-surface p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-fg">{entry.vendor_name}</p>
                  <p className="text-xs text-muted">
                    {entry.vendor_branch ? `${entry.vendor_branch} · ` : ''}
                    {fmtDate(entry.created_at)}
                  </p>
                </div>
                <Badge tone={entry.status === 'Confirmed' ? 'success' : 'warning'}>
                  {entry.status}
                </Badge>
              </div>

              <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto]">
                <div className="min-w-0">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                    Raffle item
                  </p>
                  <p className="text-sm font-medium text-fg">{entry.raffle_item}</p>
                  <p className="mt-2 text-xs font-semibold uppercase tracking-wide text-muted">
                    Their experience
                  </p>
                  <p className="mt-0.5 whitespace-pre-line text-sm text-fg">{entry.experience}</p>
                </div>
                {entry.photo_url ? (
                  <a
                    href={entry.photo_url}
                    target="_blank"
                    rel="noreferrer"
                    className="block h-32 w-full overflow-hidden rounded-xl border border-line sm:w-40"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={entry.photo_url} alt={entry.raffle_item} className="h-full w-full object-cover" />
                  </a>
                ) : null}
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs text-muted">
                  {entry.status === 'Confirmed' ? (
                    <>
                      <BadgeCheck className="h-3.5 w-3.5 text-success" />
                      Confirmed {fmtDate(entry.confirmed_at)}
                      {entry.confirmed_by ? ` by ${entry.confirmed_by}` : ''}
                    </>
                  ) : (
                    <>
                      <Clock3 className="h-3.5 w-3.5" />
                      Waiting for confirmation
                    </>
                  )}
                </span>
                {entry.status === 'Pending' ? (
                  <Button
                    size="sm"
                    leftIcon={BadgeCheck}
                    loading={busyId === entry.id}
                    onClick={() => confirm(entry)}
                  >
                    Confirm and thank
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
