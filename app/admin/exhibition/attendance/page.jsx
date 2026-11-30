'use client'

// app/admin/exhibition/attendance/page.jsx
// Exhibition Operations → Attendance. What the stands submitted (their
// experience, the raffle item and its photo) and the confirmation that thanks
// them. Confirming is what tells the vendor their entry was received.
//
// Presented like every other desk in the module: a status selector and a search
// above one table, so an officer who has worked the orders queue already knows
// where to look. The tab pills this page used to have read as a different
// product and hid the entries behind a toggle.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { BadgeCheck, Clock3, RefreshCw, Search, Store } from 'lucide-react'
import Button from '../../../components/ui/Button'
import Badge from '../../../components/ui/Badge'
import Card from '../../../components/ui/Card'
import Input from '../../../components/ui/Input'
import Select from '../../../components/ui/Select'
import Skeleton from '../../../components/ui/Skeleton'
import { Table, THead, TBody, TR, TH, TD } from '../../../components/ui/Table'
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

const STATUS_FILTERS = [
  { value: '', label: 'All entries' },
  { value: 'Pending', label: 'Pending' },
  { value: 'Confirmed', label: 'Confirmed' },
]

export default function AdminAttendancePage() {
  const toast = useToast()
  const [loading, setLoading] = useState(true)
  const [entries, setEntries] = useState([])
  const [err, setErr] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [term, setTerm] = useState('')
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

  const shown = useMemo(() => {
    const needle = term.trim().toLowerCase()
    return entries.filter((e) => {
      if (statusFilter && e.status !== statusFilter) return false
      if (!needle) return true
      return [e.vendor_name, e.vendor_branch, e.raffle_item, e.experience]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(needle))
    })
  }, [entries, statusFilter, term])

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
    <div className="mx-auto w-full max-w-6xl space-y-4 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-semibold tracking-tight text-fg sm:text-2xl">
            Attendance
          </h1>
          <p className="mt-1 text-sm text-muted">
            Raffle entries from the stands — their experience of the exhibition and the item they
            are submitting. Confirming thanks the vendor.
            {!loading && entries.length ? (
              <span className="ml-1 text-muted">
                {counts.Pending} pending · {counts.Confirmed} confirmed.
              </span>
            ) : null}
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

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative w-full sm:max-w-xs">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
            strokeWidth={2}
            aria-hidden="true"
          />
          <Input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Search stand, item or experience"
            className="pl-9"
            aria-label="Search attendance entries"
          />
        </div>
        <Select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="w-full sm:w-44"
          aria-label="Filter by status"
        >
          {STATUS_FILTERS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </Select>
      </div>

      {/* Phones get cards, the way the order queues do: a six-column table at
          360px forced a sideways scroll to reach the Confirm button. */}
      <div className="space-y-3 sm:hidden">
        {loading ? (
          [0, 1].map((i) => <Skeleton key={i} className="h-40 rounded-2xl" />)
        ) : shown.length === 0 ? (
          <div className="rounded-2xl border border-line bg-surface px-4 py-10 text-center">
            <Store className="mx-auto mb-2 h-8 w-8 text-muted" strokeWidth={1.5} />
            <p className="text-sm font-medium text-fg">
              {entries.length ? 'No entries match these filters.' : 'No attendance entries yet.'}
            </p>
            <p className="mt-1 text-xs text-muted">
              {entries.length
                ? 'Clear the search or pick another status.'
                : 'Stands submit their attendance from the vendor portal.'}
            </p>
          </div>
        ) : (
          shown.map((entry) => (
              <div key={`att-card-${entry.id}`} className="rounded-2xl border border-line bg-surface p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-fg">{entry.vendor_name}</p>
                    <p className="text-chips text-muted">{entry.vendor_branch || '—'}</p>
                  </div>
                  <Badge tone={entry.status === 'Confirmed' ? 'success' : 'warning'}>{entry.status}</Badge>
                </div>
                <p className="mt-3 text-chips font-semibold uppercase tracking-wide text-muted">Raffle item</p>
                <p className="text-sm font-medium text-fg">{entry.raffle_item}</p>
                {entry.photo_url ? (
                  <a href={entry.photo_url} target="_blank" rel="noreferrer" className="text-chips text-brand">
                    View photo
                  </a>
                ) : null}
                <p className="mt-2 text-chips font-semibold uppercase tracking-wide text-muted">Their experience</p>
                <p className="mt-0.5 whitespace-pre-line text-sm text-muted">{entry.experience}</p>
                <div className="mt-3 flex items-center justify-between gap-2 border-t border-line-subtle pt-3">
                  <span className="text-chips text-muted">{fmtDate(entry.created_at)}</span>
                  {entry.status === 'Pending' ? (
                    <Button size="sm" leftIcon={BadgeCheck} loading={busyId === entry.id} onClick={() => confirm(entry)}>
                      Confirm and thank
                    </Button>
                  ) : (
                    <span className="text-chips text-muted">Confirmed {fmtDate(entry.confirmed_at)}</span>
                  )}
                </div>
              </div>
            ))
        )}
      </div>

      {/* The Card's own display is flex, so it is wrapped rather than given
          `hidden`: the utility would lose to the component's base class. */}
      <div className="hidden sm:block">
      <Card className="gap-0 overflow-hidden p-0">
        <div className="overflow-x-auto">
          <Table>
            <THead>
              <TR>
                <TH>Stand</TH>
                <TH>Raffle item</TH>
                <TH>Their experience</TH>
                <TH>Submitted</TH>
                <TH>Status</TH>
                <TH className="text-right">Action</TH>
              </TR>
            </THead>
            <TBody>
              {loading
                ? [0, 1, 2, 3, 4].map((i) => (
                    <TR key={`attendance-skeleton-${i}`} className="sakani-skeleton">
                      <TD><Skeleton className="h-4 w-40" /></TD>
                      <TD><Skeleton className="h-4 w-28" /></TD>
                      <TD><Skeleton className="h-4 w-full max-w-md" /></TD>
                      <TD><Skeleton className="h-4 w-24" /></TD>
                      <TD><Skeleton className="h-5 w-20 rounded-full" /></TD>
                      <TD><Skeleton className="ml-auto h-8 w-32 rounded-lg" /></TD>
                    </TR>
                  ))
                : shown.map((entry) => (
                    <TR key={entry.id}>
                      <TD>
                        <div className="font-medium text-fg">{entry.vendor_name}</div>
                        <div className="text-chips text-muted">
                          {entry.vendor_branch || '—'}
                        </div>
                      </TD>
                      <TD>
                        <div className="font-medium text-fg">{entry.raffle_item}</div>
                        {entry.photo_url ? (
                          <a
                            href={entry.photo_url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-chips text-brand underline-offset-2 hover:underline"
                          >
                            View photo
                          </a>
                        ) : null}
                      </TD>
                      <TD>
                        <p className="max-w-md whitespace-pre-line text-sm text-muted line-clamp-3">
                          {entry.experience}
                        </p>
                      </TD>
                      <TD className="whitespace-nowrap text-muted">{fmtDate(entry.created_at)}</TD>
                      <TD>
                        <Badge tone={entry.status === 'Confirmed' ? 'success' : 'warning'}>
                          {entry.status}
                        </Badge>
                        <div className="mt-1 flex items-center gap-1.5 text-chips text-muted">
                          {entry.status === 'Confirmed' ? (
                            <>
                              <BadgeCheck className="h-3.5 w-3.5 text-success" />
                              {entry.confirmed_by ? `by ${entry.confirmed_by}` : 'Confirmed'}
                            </>
                          ) : (
                            <>
                              <Clock3 className="h-3.5 w-3.5" />
                              Waiting
                            </>
                          )}
                        </div>
                      </TD>
                      <TD className="text-right">
                        {entry.status === 'Pending' ? (
                          <Button
                            size="sm"
                            leftIcon={BadgeCheck}
                            loading={busyId === entry.id}
                            onClick={() => confirm(entry)}
                          >
                            Confirm and thank
                          </Button>
                        ) : (
                          <span className="text-chips text-muted">{fmtDate(entry.confirmed_at)}</span>
                        )}
                      </TD>
                    </TR>
                  ))}
            </TBody>
          </Table>
        </div>

        {!loading && shown.length === 0 ? (
          <div className="bg-subtle px-4 py-12 text-center">
            <Store className="mx-auto mb-2 h-8 w-8 text-muted" strokeWidth={1.5} />
            <p className="text-sm font-medium text-fg">
              {entries.length ? 'No entries match these filters.' : 'No attendance entries yet.'}
            </p>
            <p className="mt-1 text-xs text-muted">
              {entries.length
                ? 'Clear the search or pick another status.'
                : 'Stands submit their attendance from the vendor portal; entries appear here as they come in.'}
            </p>
          </div>
        ) : null}
      </Card>
      </div>
    </div>
  )
}
