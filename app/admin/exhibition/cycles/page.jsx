'use client'

// app/admin/exhibition/cycles/page.jsx
// Exhibition cycle management — one season per branch. Create, activate,
// close and edit cycles; each branch runs its own exhibition with its own
// vendors.
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CalendarPlus, Pencil, Play, RefreshCw, Trash2, X } from 'lucide-react'
import ProtectedRoute from '../../../components/ProtectedRoute'
import Button from '../../../components/ui/Button'
import Badge from '../../../components/ui/Badge'
import Card from '../../../components/ui/Card'
import { Table, THead, TBody, TR, TH, TD } from '../../../components/ui/Table'
import Input from '../../../components/ui/Input'
import Label from '../../../components/ui/Label'
import Select from '../../../components/ui/Select'
import DraggableModal from '../../../components/DraggableModal'
import Skeleton from '../../../components/ui/Skeleton'
import ExhibitionCycleBranches from '../../../components/ExhibitionCycleBranches'

const STATUS_STYLES = {
  active: 'success',
  draft: 'neutral',
  closed: 'neutral',
}

// Dates are stored as instants and read by admins in Nigeria, so the day is
// always named in the co-op's own zone — never the server's or the viewer's.
function fmtDate(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'Africa/Lagos',
    })
  } catch {
    return '—'
  }
}

// The day the admin originally picked, read back in the same zone: a start
// written at 00:00 Nigerian time is the previous day in UTC, and slicing the
// ISO string would show it a day early the next time the form is opened.
function toDateInput(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

// A picked date is a Nigerian day, so the offset is explicit: "ends 14 Dec"
// has to mean the end of 14 Dec, not 00:59 on the 15th.
const dayStart = (date) => (date ? `${date}T00:00:00+01:00` : null)
const dayEnd = (date) => (date ? `${date}T23:59:59+01:00` : null)

// Exported so app/admin/exhibition/data/page.jsx can reuse the cycles UI
// in-line (importing a named export from a client page keeps those modules
// in one client bundle — the dev-server warned when this was not exported).
export function ExhibitionCyclesContent() {
  const [cycles, setCycles] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const [modal, setModal] = useState(null) // 'create' | edit cycle object
  const [form, setForm] = useState({})
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setMsg(null)
    try {
      const c = await fetch('/api/admin/exhibition/cycles', { cache: 'no-store' }).then((r) => r.json())
      if (c?.ok) setCycles(c.cycles || [])
      else setMsg({ type: 'error', text: c?.error || 'Failed to load cycles' })
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const openCreate = () => {
    setForm({ status: 'draft', vendor_deduction_rate_pct: 6, loan_interest_rate_pct: 13 })
    setModal('create')
  }

  const openEdit = (c) => {
    setForm({
      name: c.name || '',
      code: c.code || '',
      status: c.status || 'draft',
      starts_at: toDateInput(c.starts_at),
      ends_at: toDateInput(c.ends_at),
      vendor_deduction_rate_pct: c.vendor_deduction_rate_pct,
      loan_interest_rate_pct: c.loan_interest_rate_pct,
    })
    setModal(c)
  }

  const saveCreate = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch('/api/admin/exhibition/cycles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          code: form.code,
          status: form.status,
          starts_at: dayStart(form.starts_at),
          ends_at: dayEnd(form.ends_at),
          vendor_deduction_rate_pct: Number(form.vendor_deduction_rate_pct),
          loan_interest_rate_pct: Number(form.loan_interest_rate_pct),
        }),
      })
      const json = await res.json()
      if (!json.ok) throw new Error(json.error || 'Failed to create cycle')
      setModal(null)
      await load()
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
    } finally {
      setBusy(false)
    }
  }

  const saveEdit = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch('/api/admin/exhibition/cycles', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: modal.id,
          name: form.name,
          code: form.code,
          status: form.status,
          starts_at: dayStart(form.starts_at),
          ends_at: dayEnd(form.ends_at),
          vendor_deduction_rate_pct: Number(form.vendor_deduction_rate_pct),
          loan_interest_rate_pct: Number(form.loan_interest_rate_pct),
        }),
      })
      const json = await res.json()
      if (!json.ok) throw new Error(json.error || 'Failed to update cycle')
      setModal(null)
      await load()
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
    } finally {
      setBusy(false)
    }
  }

  const setStatus = async (c, status) => {
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch('/api/admin/exhibition/cycles', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: c.id, status }),
      })
      const json = await res.json()
      if (!json.ok) throw new Error(json.error || 'Failed to update status')
      await load()
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
    } finally {
      setBusy(false)
    }
  }

  const confirmDelete = async () => {
    const id = Number(deleteTarget?.id)
    if (!Number.isFinite(id) || id <= 0) return
    if (deleting) return
    setDeleting(true)
    setMsg(null)
    try {
      const res = await fetch(`/api/admin/exhibition/cycles?id=${encodeURIComponent(String(id))}`, { method: 'DELETE' })
      const json = await res.json().catch(() => ({}))
      if (!json?.ok) throw new Error(json?.error || 'Failed to delete cycle')
      setDeleteTarget(null)
      setMsg({ type: 'success', text: `Deleted "${deleteTarget.name || 'cycle'}"` })
      await load()
    } catch (e) {
      setMsg({ type: 'error', text: e.message })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="p-4 sm:p-6 lg:p-8">
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-h2 font-bold tracking-tight text-fg">Exhibition Cycles</h1>
            <p className="mt-0.5 text-sm text-muted">One exhibition season serves every branch — vendors, products and orders roll up per branch.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" leftIcon={RefreshCw} onClick={load} disabled={loading || busy}>
              Refresh
            </Button>
            <Button size="sm" leftIcon={CalendarPlus} onClick={openCreate}>
              New Cycle
            </Button>
          </div>
        </div>

        {msg && (
          <div className={`mb-4 rounded-xl border px-4 py-3 text-sm ${msg.type === 'error' ? 'border-danger-border bg-danger-bg text-danger-fg' : 'border-success-border bg-success-bg text-success-fg'}`}>
            {msg.text}
          </div>
        )}

        <Card className="p-0">
          {loading ? (
            <div className="space-y-3 p-4">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : cycles.length === 0 ? (
            <div className="rounded-xl bg-subtle px-4 py-10 text-center text-sm text-muted">
              No exhibition cycles yet. Create one to open the exhibition for every branch.
            </div>
          ) : (
            <>
              <div className="hidden md:block">
                <Table>
                  <THead>
                <TR>
                  <TH>Cycle</TH>
                  <TH>Status</TH>
                  <TH className="text-right">Vendors</TH>
                  <TH className="text-right">Orders</TH>
                  <TH>Dates</TH>
                  <TH className="text-right">Rates</TH>
                  <TH>Actions</TH>
                </TR>
              </THead>
              <TBody>
                {cycles.map((c) => (
                  <TR key={c.id}>
                    <TD>
                      <div className="font-medium text-fg">{c.name}</div>
                      <div className="text-xs text-muted">{c.code}</div>
                    </TD>
                    <TD>
                      <Badge tone={STATUS_STYLES[c.status] || 'neutral'} variant="subtle">
                        {c.status}
                      </Badge>
                    </TD>
                    <TD className="text-right tabular-nums">{c.vendors}</TD>
                    <TD className="text-right tabular-nums">{c.orders}</TD>
                    <TD className="text-muted">
                      <div>{fmtDate(c.starts_at)}</div>
                      <div className="text-xs">→ {fmtDate(c.ends_at)}</div>
                    </TD>
                    <TD className="text-right">
                      <div className="text-xs text-muted">loan {c.loan_interest_rate_pct}%</div>
                      <div className="text-xs text-muted">vend {c.vendor_deduction_rate_pct}%</div>
                    </TD>
                    <TD>
                      <div className="flex items-center gap-1">
                        {c.status !== 'active' ? (
                          <Button size="sm" variant="success" leftIcon={Play} onClick={() => setStatus(c, 'active')} disabled={busy}>
                            Open
                          </Button>
                        ) : (
                          <Button size="sm" variant="secondary" onClick={() => setStatus(c, 'closed')} disabled={busy}>
                            Close
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" leftIcon={Pencil} onClick={() => openEdit(c)} disabled={busy}>
                          Edit
                        </Button>
                        <Button size="sm" variant="danger" leftIcon={Trash2} onClick={() => setDeleteTarget(c)} disabled={busy || c.status === 'active'} title={c.status === 'active' ? 'Close the cycle before deleting' : 'Delete cycle'}>
                          Delete
                        </Button>
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
                </Table>
              </div>

              {/* Phones get cycle cards with all figures and actions visible. */}
              <div className="divide-y divide-line md:hidden">
                {cycles.map((c) => (
                  <div key={c.id} className="p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-medium text-fg">{c.name}</div>
                        <div className="text-xs text-muted">{c.code}</div>
                      </div>
                      <Badge tone={STATUS_STYLES[c.status] || 'neutral'} variant="subtle">
                        {c.status}
                      </Badge>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                      <div>
                        <div className="text-subtext">Vendors</div>
                        <div className="font-medium tabular-nums text-fg">{c.vendors}</div>
                      </div>
                      <div>
                        <div className="text-subtext">Orders</div>
                        <div className="font-medium tabular-nums text-fg">{c.orders}</div>
                      </div>
                      <div>
                        <div className="text-subtext">Dates</div>
                        <div className="text-fg">{fmtDate(c.starts_at)} → {fmtDate(c.ends_at)}</div>
                      </div>
                      <div>
                        <div className="text-subtext">Rates</div>
                        <div className="text-fg">Loan {c.loan_interest_rate_pct}% · Vendor {c.vendor_deduction_rate_pct}%</div>
                      </div>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      {c.status !== 'active' ? (
                        <Button size="sm" variant="success" leftIcon={Play} onClick={() => setStatus(c, 'active')} disabled={busy}>
                          Open
                        </Button>
                      ) : (
                        <Button size="sm" variant="secondary" onClick={() => setStatus(c, 'closed')} disabled={busy}>
                          Close
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" leftIcon={Pencil} onClick={() => openEdit(c)} disabled={busy}>
                        Edit
                      </Button>
                      <div className="col-span-2">
                        <Button className="w-full" size="sm" variant="danger" leftIcon={Trash2} onClick={() => setDeleteTarget(c)} disabled={busy || c.status === 'active'} title={c.status === 'active' ? 'Close the cycle before deleting' : 'Delete cycle'}>
                          Delete
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </Card>

        {/* Per-branch participation for the selected season. */}
        <div className="mt-6">
          <ExhibitionCycleBranches />
        </div>

        <DraggableModal
          open={!!modal}
          onClose={() => setModal(null)}
          title={modal === 'create' ? 'New exhibition cycle' : 'Edit cycle'}
        >
          <div className="space-y-4">

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="exh-cycle-name">Cycle name</Label>
                <Input id="exh-cycle-name" value={form.name || ''} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Coop Exhibition 2026" />
              </div>
              <div>
                <Label htmlFor="exh-cycle-code">Code</Label>
                <Input id="exh-cycle-code" value={form.code || ''} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })} placeholder="e.g. EXH-2026" />
              </div>
            </div>
            <div>
              <Label htmlFor="exh-cycle-status">Status</Label>
              <Select id="exh-cycle-status" value={form.status || 'draft'} onChange={(e) => setForm({ ...form, status: e.target.value })} className="w-full">
                <option value="draft">Draft (preparing)</option>
                <option value="active">Active (open now)</option>
                <option value="closed">Closed</option>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="exh-cycle-start">Starts</Label>
                <Input id="exh-cycle-start" type="date" value={form.starts_at || ''} onChange={(e) => setForm({ ...form, starts_at: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="exh-cycle-end">Ends</Label>
                <Input id="exh-cycle-end" type="date" value={form.ends_at || ''} onChange={(e) => setForm({ ...form, ends_at: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="exh-cycle-loan-rate">Loan interest (%)</Label>
                <Input id="exh-cycle-loan-rate" type="number" value={form.loan_interest_rate_pct ?? 13} onChange={(e) => setForm({ ...form, loan_interest_rate_pct: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="exh-cycle-vend-rate">Vendor deduction (%)</Label>
                <Input id="exh-cycle-vend-rate" type="number" value={form.vendor_deduction_rate_pct ?? 6} onChange={(e) => setForm({ ...form, vendor_deduction_rate_pct: e.target.value })} />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setModal(null)}>Cancel</Button>
              <Button loading={busy} onClick={modal === 'create' ? saveCreate : saveEdit}>
                {modal === 'create' ? 'Create cycle' : 'Save changes'}
              </Button>
            </div>
          </div>
        </DraggableModal>

        <DraggableModal
          open={!!deleteTarget}
          onClose={() => {
            if (deleting) return
            setDeleteTarget(null)
          }}
          title="Delete exhibition cycle?"
        >
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-xl border border-danger-border bg-danger-bg/50 p-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-danger-fg" strokeWidth={2} />
              <div className="text-sm text-fg">
                <p className="font-semibold text-danger-fg">{deleteTarget?.name || 'This cycle'}</p>
                <p className="mt-1 text-xs text-muted">
                  This permanently deletes the season and its vendors, products and categories.
                  Cycles that already have orders can&apos;t be deleted.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={deleting}>
                Cancel
              </Button>
              <Button variant="danger" leftIcon={Trash2} loading={deleting} onClick={confirmDelete}>
                {deleting ? 'Deleting…' : 'Delete cycle'}
              </Button>
            </div>
          </div>
        </DraggableModal>
      </div>
  )
}

export default function ExhibitionCyclesPage() {
  return (
    <ProtectedRoute allowedRoles={['admin']}>
      <ExhibitionCyclesContent />
    </ProtectedRoute>
  )
}
