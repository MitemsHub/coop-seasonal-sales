'use client'

// app/components/ExhibitionCycleBranches.jsx
// "Branches in this season" — the switchboard for per-branch participation
// inside one exhibition cycle.
//
// The season stays org-wide; each branch has its own state and selling window.
// Winding a branch down stops new orders but leaves approving, delivering and
// vendor payouts working, so a finished location can be cleared without
// freezing its desk.
import { useCallback, useEffect, useState } from 'react'
import { Pencil, RefreshCw, Trash2 } from 'lucide-react'
import Button from './ui/Button'
import Card from './ui/Card'
import Badge from './ui/Badge'
import Input from './ui/Input'
import Label from './ui/Label'
import Select from './ui/Select'
import DraggableModal from './DraggableModal'
import { Table, THead, TBody, TR, TH, TD } from './ui/Table'
import { BRANCH_PARTICIPATION_STATUSES } from '@/lib/exhibitionBranchAccess'

const API = '/api/admin/exhibition/cycle-branches'

// Presentation only; the status list itself comes from the lib so the panel
// cannot drift from what the API accepts.
const LABELS = { planned: 'Planned', live: 'Live', winding_down: 'Winding down', closed: 'Closed' }
const TONES = { planned: 'info', live: 'success', winding_down: 'warning', closed: 'neutral' }
const STATUS_OPTIONS = BRANCH_PARTICIPATION_STATUSES.map((value) => ({ value, label: LABELS[value] }))

// Same zone the API's reasons use, so the window column and the badge under it
// never name different days for the same instant.
function fmtDate(value) {
  if (!value) return '—'
  return new Date(value).toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Africa/Lagos',
  })
}

const toDateInput = (value) => (value ? String(value).slice(0, 10) : '')

// Counts come from the database as exact totals (a season can hold 9,000
// products). They arrive as null when they could not be read — show that as
// "—" so it is never mistaken for "none".
const fmtCount = (n) => (Number.isFinite(n) ? n.toLocaleString('en-GB') : '—')

// Unknown counts block removal as well: the server refuses to drop a branch
// that still holds trade, so don't offer the button on a figure we lack.
const holdsTrade = (row) => row.orders !== 0 || row.products !== 0

export default function ExhibitionCycleBranches() {
  const [cycles, setCycles] = useState([])
  const [cycleId, setCycleId] = useState('')
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState(null)
  const [editing, setEditing] = useState(null) // the branch being edited, with date-input strings

  const loadBranches = useCallback(async (id, quiet = false) => {
    if (!id) {
      setRows([])
      return
    }
    if (!quiet) {
      setLoading(true)
      setMsg(null)
    }
    try {
      const res = await fetch(`${API}?cycle_id=${encodeURIComponent(id)}`, { cache: 'no-store' })
      const json = await res.json()
      if (!json?.ok) throw new Error(json?.error || 'Failed to load branches')
      setRows(json.branches || [])
      if (json.participation_ready === false) {
        setMsg({
          type: 'error',
          text: 'Branch participation is not set up yet. Run migrations/add-exhibition-cycle-branches.sql in Supabase; until then every branch with goods is live.',
        })
      }
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [])

  const loadCycles = useCallback(async () => {
    const res = await fetch('/api/admin/exhibition/cycles', { cache: 'no-store' })
    const json = await res.json()
    if (!json?.ok) throw new Error(json?.error || 'Failed to load seasons')
    const list = json.cycles || []
    setCycles(list)
    setCycleId((cur) => {
      if (cur && list.some((c) => String(c.id) === String(cur))) return cur
      const active = list.find((c) => c.status === 'active') || list[0]
      return active ? String(active.id) : ''
    })
  }, [])

  useEffect(() => {
    loadCycles().catch((e) => {
      setMsg({ type: 'error', text: e.message })
      setLoading(false)
    })
  }, [loadCycles])

  useEffect(() => {
    loadBranches(cycleId)
  }, [cycleId, loadBranches])

  const cycle = cycles.find((c) => String(c.id) === String(cycleId)) || null
  const inSeason = rows.filter((r) => r.in_season)
  const outOfSeason = rows.filter((r) => !r.in_season)

  // Every write is the same upsert keyed by (cycle, branch); only the payload
  // and the confirmation differ.
  const send = async (key, url, init, successText) => {
    if (busy) return false
    setBusy(key)
    setMsg(null)
    try {
      const res = await fetch(url, init)
      const json = await res.json().catch(() => ({}))
      if (!json?.ok) throw new Error(json?.error || 'Failed to save branch')
      setMsg({ type: 'success', text: successText })
      await loadBranches(cycleId, true)
      return true
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
      return false
    } finally {
      setBusy('')
    }
  }

  const save = (key, payload, successText) =>
    send(
      key,
      API,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cycle_id: Number(cycleId), ...payload }),
      },
      successText
    )

  const remove = (row) =>
    send(
      `remove:${row.branch_id}`,
      `${API}?cycle_id=${encodeURIComponent(cycleId)}&branch_id=${encodeURIComponent(row.branch_id)}`,
      { method: 'DELETE' },
      `${row.name} removed from this season`
    )

  const openEdit = (row) =>
    setEditing({
      branch_id: row.branch_id,
      name: row.name,
      status: row.status,
      opens_at: toDateInput(row.opens_at),
      closes_at: toDateInput(row.closes_at),
      note: row.note || '',
    })

  const saveEdit = async () => {
    const ok = await save(
      'edit',
      {
        branch_id: editing.branch_id,
        status: editing.status,
        // A picked date is a Nigerian day, so pin the offset: without it the
        // server reads "6 Dec 23:59" as UTC and the branch stops on 6 Dec at
        // 00:59 instead of at the end of the day.
        opens_at: editing.opens_at ? `${editing.opens_at}T00:00:00+01:00` : null,
        closes_at: editing.closes_at ? `${editing.closes_at}T23:59:59+01:00` : null,
        note: editing.note || '',
      },
      `${editing.name} saved`
    )
    if (ok) setEditing(null)
  }

  const statusSelect = (row, className) => (
    <Select
      aria-label={`${row.name} state`}
      value={row.status}
      onChange={(e) => save(`status:${row.branch_id}`, { branch_id: row.branch_id, status: e.target.value }, `${row.name}: ${LABELS[e.target.value]}`)}
      disabled={Boolean(busy)}
      className={className}
    >
      {STATUS_OPTIONS.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </Select>
  )

  return (
    <Card>
      <Card.Header>
        <Card.Title>Branches in this season</Card.Title>
        <Card.Description>
          One season covers every location, and each branch has its own switch. <strong>Live</strong> takes orders
          inside its own window; <strong>winding down</strong> stops new orders but keeps approvals, delivery,
          cancellations and vendor payouts working until the queue is clear; <strong>closed</strong> keeps the history
          only. Dates flip a planned branch to live (and stop sales when the window ends) without anyone pressing
          anything.
        </Card.Description>
      </Card.Header>
      <Card.Body>
        {msg && (
          <div
            className={`mb-4 rounded-xl border px-4 py-3 text-sm ${
              msg.type === 'error'
                ? 'border-danger-border bg-danger-bg text-danger-fg'
                : 'border-success-border bg-success-bg text-success-fg'
            }`}
          >
            {msg.text}
          </div>
        )}

        {cycles.length === 0 ? (
          <p className="rounded-lg bg-subtle px-4 py-6 text-center text-sm text-muted">
            No exhibition seasons yet — create one above to manage its branches.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="w-full sm:max-w-sm">
                <Label htmlFor="exh-branch-cycle">Season</Label>
                <Select
                  id="exh-branch-cycle"
                  value={cycleId}
                  onChange={(e) => setCycleId(e.target.value)}
                  className="w-full"
                >
                  {cycles.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.code}){c.status === 'active' ? ' · Active' : ''}
                    </option>
                  ))}
                </Select>
              </div>
              <Button variant="ghost" size="sm" leftIcon={RefreshCw} onClick={() => loadBranches(cycleId)} disabled={loading}>
                Refresh
              </Button>
            </div>

            {cycle && (
              <p className="text-xs text-muted">
                Season window {fmtDate(cycle.starts_at)} → {fmtDate(cycle.ends_at)}. Branch windows below override it
                for that location only.
              </p>
            )}

            {loading ? (
              <p className="rounded-lg bg-subtle px-4 py-8 text-center text-sm text-muted">Loading branches…</p>
            ) : (
              <>
                <div className="hidden md:block">
                  <Table>
                    <THead>
                      <TR>
                        <TH>Branch</TH>
                        <TH>State</TH>
                        <TH>Selling window</TH>
                        <TH className="text-right">Vendors</TH>
                        <TH className="text-right">Products</TH>
                        <TH className="text-right">Orders</TH>
                        <TH>Control</TH>
                      </TR>
                    </THead>
                    <TBody>
                      {inSeason.map((row) => (
                        <TR key={row.branch_id}>
                          <TD>
                            <div className="font-medium text-fg">{row.name}</div>
                            <div className="text-xs text-muted">{row.code}</div>
                          </TD>
                          <TD>
                            <Badge tone={TONES[row.effective_status] || 'neutral'} variant="subtle">
                              {LABELS[row.effective_status] || row.effective_status}
                            </Badge>
                            <div className="mt-1 max-w-[15rem] text-xs text-muted">{row.reason || '—'}</div>
                          </TD>
                          <TD className="text-muted">
                            <div>{fmtDate(row.opens_at)}</div>
                            <div className="text-xs">→ {fmtDate(row.closes_at)}</div>
                          </TD>
                          <TD className="text-right tabular-nums">{fmtCount(row.vendors)}</TD>
                          <TD className="text-right tabular-nums">{fmtCount(row.products)}</TD>
                          <TD className="text-right tabular-nums">
                            {fmtCount(row.orders)}
                            {row.open_orders > 0 && (
                              <div className="text-xs text-warning-fg">{fmtCount(row.open_orders)} open</div>
                            )}
                          </TD>
                          <TD>
                            <div className="flex items-center gap-1">
                              {statusSelect(row, 'w-40')}
                              <Button
                                size="sm"
                                variant="ghost"
                                leftIcon={Pencil}
                                onClick={() => openEdit(row)}
                                disabled={Boolean(busy)}
                                title="Change the selling window and note"
                              >
                                Edit
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                leftIcon={Trash2}
                                onClick={() => remove(row)}
                                disabled={Boolean(busy) || holdsTrade(row)}
                                title={
                                  holdsTrade(row) ? 'Close the branch instead — it still holds trade' : 'Remove from this season'
                                }
                              />
                            </div>
                          </TD>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                </div>

                {/* Phones: one card per branch with the same control. */}
                <div className="divide-y divide-line rounded-xl border border-line md:hidden">
                  {inSeason.map((row) => (
                    <div key={row.branch_id} className="p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-medium text-fg">{row.name}</div>
                          <div className="text-xs text-muted">{row.code}</div>
                        </div>
                        <Badge tone={TONES[row.effective_status] || 'neutral'} variant="subtle">
                          {LABELS[row.effective_status] || row.effective_status}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted">{row.reason || '—'}</p>
                      <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
                        <div>
                          <div className="text-subtext">Window</div>
                          <div className="text-fg">
                            {fmtDate(row.opens_at)} → {fmtDate(row.closes_at)}
                          </div>
                        </div>
                        <div>
                          <div className="text-subtext">Goods</div>
                          <div className="text-fg">
                            {fmtCount(row.products)} products · {fmtCount(row.vendors)} stands
                          </div>
                        </div>
                        <div>
                          <div className="text-subtext">Orders</div>
                          <div className="text-fg">
                            {fmtCount(row.orders)}
                            {row.open_orders > 0 ? ` · ${fmtCount(row.open_orders)} open` : ''}
                          </div>
                        </div>
                      </div>
                      <div className="mt-3 flex items-center gap-2">
                        {statusSelect(row, 'flex-1')}
                        <Button size="sm" variant="secondary" leftIcon={Pencil} onClick={() => openEdit(row)} disabled={Boolean(busy)}>
                          Edit
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>

                {inSeason.length === 0 && (
                  <p className="rounded-lg bg-subtle px-4 py-8 text-center text-sm text-muted">
                    No branch is in this season yet. Add one below to open it for that location.
                  </p>
                )}

                {outOfSeason.length > 0 && (
                  <div className="rounded-xl border border-line-subtle bg-subtle/40 p-3">
                    <div className="text-sm font-medium text-fg">Not taking part</div>
                    <p className="mt-0.5 text-xs text-muted">
                      These branches are not in this season, so members cannot choose them. Adding one starts it as
                      planned — no member can order there until you set its window and make it live.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {outOfSeason.map((row) => (
                        <span
                          key={row.branch_id}
                          className="inline-flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg"
                        >
                          {row.name}
                          <button
                            type="button"
                            className="font-medium text-brand-fg hover:underline disabled:opacity-50"
                            disabled={Boolean(busy)}
                            onClick={() =>
                              save(`add:${row.branch_id}`, { branch_id: row.branch_id, status: 'planned' }, `${row.name} added as planned`)
                            }
                          >
                            Add
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <DraggableModal
          open={!!editing}
          onClose={() => {
            if (busy) return
            setEditing(null)
          }}
          title={editing ? `${editing.name} — season settings` : 'Branch'}
        >
          {editing && (
            <div className="space-y-4">
              <div>
                <Label htmlFor="exh-branch-status">State</Label>
                <Select
                  id="exh-branch-status"
                  value={editing.status}
                  onChange={(e) => setEditing({ ...editing, status: e.target.value })}
                  className="w-full"
                >
                  {STATUS_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
                <p className="mt-1 text-xs text-muted">
                  Live sells inside the window. Winding down stops new orders but keeps approvals, delivery and payouts
                  running. Closed keeps the history only.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="exh-branch-opens">Opens</Label>
                  <Input
                    id="exh-branch-opens"
                    type="date"
                    value={editing.opens_at}
                    onChange={(e) => setEditing({ ...editing, opens_at: e.target.value })}
                  />
                </div>
                <div>
                  <Label htmlFor="exh-branch-closes">Closes</Label>
                  <Input
                    id="exh-branch-closes"
                    type="date"
                    value={editing.closes_at}
                    onChange={(e) => setEditing({ ...editing, closes_at: e.target.value })}
                  />
                </div>
              </div>
              <p className="text-xs text-muted">
                Leave both empty for a branch that is live until you switch it off. A planned branch opens itself on its
                start date; a live branch stops new orders at its closing date and can then be wound down.
              </p>
              <div>
                <Label htmlFor="exh-branch-note">Note (optional)</Label>
                <Input
                  id="exh-branch-note"
                  value={editing.note}
                  onChange={(e) => setEditing({ ...editing, note: e.target.value })}
                  placeholder="e.g. Abuja hall closed after 6 Dec"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" onClick={() => setEditing(null)} disabled={Boolean(busy)}>
                  Cancel
                </Button>
                <Button loading={busy === 'edit'} onClick={saveEdit}>
                  Save changes
                </Button>
              </div>
            </div>
          )}
        </DraggableModal>
      </Card.Body>
    </Card>
  )
}
