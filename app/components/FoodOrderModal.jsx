// app/components/FoodOrderModal.jsx
// The admin desk places a food order on a member's behalf, the way the shop
// does for the member themselves: find the member by staff ID or name, choose
// the delivery location, then pick the items that location sells and their
// quantities. Pricing, savings/loan limits and the cycle window are all
// re-checked by /api/orders, so this form never decides eligibility itself.
'use client'

import { useEffect, useMemo, useState } from 'react'
import { CheckCircle2, Loader2, Search, X } from 'lucide-react'
import DraggableModal from './DraggableModal'
import Button from './ui/Button'

const money = (n) => `₦${Number(n || 0).toLocaleString()}`
const PAYMENTS = ['Cash', 'Savings', 'Loan']
const inputCls =
  'w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-subtext focus:border-brand focus:outline-none'

const qtyValue = (raw) => Math.max(0, Math.min(9999, Math.trunc(Number(raw) || 0)))

function memberLine(m) {
  return [m.member_id, m.branch_name, m.department_name].map((v) => String(v || '').trim()).filter(Boolean).join(' · ')
}

export default function FoodOrderModal({ open, onClose, onCreated }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [searching, setSearching] = useState(false)
  const [member, setMember] = useState(null)
  const [eligibility, setEligibility] = useState(null)
  const [eligibilityLoading, setEligibilityLoading] = useState(false)

  const [branches, setBranches] = useState([])
  const [branchCode, setBranchCode] = useState('')
  // Which cycle the order is filed under. The desk fills the latest cycle by
  // default and can drop back to an earlier one it still has to record.
  const [cycles, setCycles] = useState([])
  const [cycleId, setCycleId] = useState('')
  const [items, setItems] = useState([])
  const [itemsLoading, setItemsLoading] = useState(false)
  const [itemTerm, setItemTerm] = useState('')
  const [qty, setQty] = useState({})

  const [departments, setDepartments] = useState([])
  const [department, setDepartment] = useState('')
  const [payment, setPayment] = useState('Cash')

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState(null)

  const reset = () => {
    setQuery('')
    setResults([])
    setSearching(false)
    setMember(null)
    setEligibility(null)
    setEligibilityLoading(false)
    setBranchCode('')
    setCycleId('')
    setItems([])
    setItemsLoading(false)
    setItemTerm('')
    setQty({})
    setDepartment('')
    setPayment('Cash')
    setSubmitting(false)
    setError('')
    setCreated(null)
  }

  useEffect(() => {
    if (!open) {
      reset()
      return
    }
    setError('')
    setCreated(null)
    setQuery('')
    setResults([])
    setMember(null)
    setEligibility(null)
    setBranchCode('')
    setCycleId('')
    setItems([])
    setQty({})
    setDepartment('')
    setPayment('Cash')
  }, [open])

  // Branches and departments do not change during a session, so one load per
  // open is enough.
  useEffect(() => {
    if (!open) return undefined
    let alive = true
    fetch('/api/branches/list', { cache: 'no-store' })
      .then((res) => res.json())
      .then((json) => {
        if (alive && json?.ok) setBranches(Array.isArray(json.branches) ? json.branches : [])
      })
      .catch(() => {})
    fetch('/api/departments/list', { cache: 'no-store' })
      .then((res) => res.json())
      .then((json) => {
        if (alive && json?.ok) setDepartments(Array.isArray(json.departments) ? json.departments : [])
      })
      .catch(() => {})
    // /api/admin/cycles answers newest first, so the first row is the latest.
    // That is the cycle the desk fills unless someone picks another one.
    fetch('/api/admin/cycles', { cache: 'no-store' })
      .then((res) => res.json())
      .then((json) => {
        if (!alive || !json?.ok) return
        const list = Array.isArray(json.cycles) ? json.cycles : []
        setCycles(list)
        if (list[0]?.id != null) setCycleId(String(list[0].id))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [open])

  // Member lookup — staff ID, name or phone, at least two characters.
  useEffect(() => {
    if (!open || member) return undefined
    const q = query.trim()
    if (q.length < 2) {
      setResults([])
      setSearching(false)
      return undefined
    }
    let alive = true
    setSearching(true)
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/admin/members/search?q=${encodeURIComponent(q)}`, { cache: 'no-store' })
        const json = await res.json()
        if (alive) setResults(Array.isArray(json?.members) ? json.members : [])
      } catch {
        if (alive) setResults([])
      } finally {
        if (alive) setSearching(false)
      }
    }, 300)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [query, member, open])

  // The location's own shelf and prices. Same endpoint the member shop reads,
  // so the desk sees exactly what the member would see.
  useEffect(() => {
    if (!open || !branchCode || !cycleId) {
      setItems([])
      setQty({})
      return undefined
    }
    let alive = true
    setItemsLoading(true)
    setQty({})
    fetch(`/api/items/prices?branch=${encodeURIComponent(branchCode)}&cycle=${encodeURIComponent(cycleId)}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (!json?.ok) throw new Error(json?.error || 'Could not load items for this location')
        return Array.isArray(json.items) ? json.items : []
      })
      .then((rows) => {
        if (alive) setItems(rows)
      })
      .catch((e) => {
        if (alive) {
          setItems([])
          setError(e?.message || 'Could not load items for this location')
        }
      })
      .finally(() => {
        if (alive) setItemsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, branchCode, cycleId])

  // Available savings and loan room, for the desk's benefit only — the order
  // route enforces both when it is submitted.
  useEffect(() => {
    if (!open || !member?.member_id) {
      setEligibility(null)
      return undefined
    }
    let alive = true
    setEligibilityLoading(true)
    fetch(`/api/members/eligibility?member_id=${encodeURIComponent(member.member_id)}`, { cache: 'no-store' })
      .then((res) => res.json())
      .then((json) => {
        if (alive) setEligibility(json?.ok ? json.eligibility : null)
      })
      .catch(() => {
        if (alive) setEligibility(null)
      })
      .finally(() => {
        if (alive) setEligibilityLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, member?.member_id])

  const pickMember = (m) => {
    setMember(m)
    setResults([])
    setQuery('')
    setDepartment(String(m.department_name || '').trim())
    setError('')
  }

  const filteredItems = useMemo(() => {
    const q = itemTerm.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (it) => String(it.name || '').toLowerCase().includes(q) || String(it.sku || '').toLowerCase().includes(q)
    )
  }, [items, itemTerm])

  const totals = useMemo(() => {
    let units = 0
    let principal = 0
    for (const it of items) {
      const q = qtyValue(qty[it.sku])
      if (q <= 0) continue
      units += q
      principal += q * Number(it.price || 0)
    }
    const rate = Math.max(0, Number(eligibility?.interest_rate_pct ?? 0))
    const interest = payment === 'Loan' ? Math.round((principal * rate) / 100) : 0
    return { units, principal, interest, total: principal + interest, rate }
  }, [items, qty, payment, eligibility])

  const setLine = (sku, value) =>
    setQty((prev) => {
      const next = { ...prev }
      const n = qtyValue(value)
      if (n > 0) next[sku] = n
      else delete next[sku]
      return next
    })

  const submit = async () => {
    setError('')
    if (!member) return setError('Choose the member first.')
    if (!cycleId) return setError('Choose the cycle.')
    if (!branchCode) return setError('Choose the delivery location.')
    if (!department) return setError('Choose the department.')
    if (totals.units <= 0) return setError('Add at least one item.')

    setSubmitting(true)
    try {
      const lines = items
        .filter((it) => qtyValue(qty[it.sku]) > 0)
        .map((it) => ({ sku: it.sku, qty: qtyValue(qty[it.sku]) }))
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: member.member_id,
          cycleId: Number(cycleId),
          deliveryBranchCode: branchCode,
          departmentName: department,
          paymentOption: payment,
          lines,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not create the order')
      setCreated({
        order_id: json.order_id,
        total: json.total,
        payment_option: json.paymentOption || payment,
        interest: json.interest || 0,
        cycle_name: json.cycle_name || cycleName,
        member,
      })
      onCreated?.(json)
    } catch (e) {
      setError(e?.message || 'Could not create the order')
    } finally {
      setSubmitting(false)
    }
  }

  const branch = branches.find((b) => String(b.code) === String(branchCode))
  const cycleName = cycles.find((c) => String(c.id) === String(cycleId))?.name || ''

  return (
    <DraggableModal
      open={open}
      onClose={onClose}
      widthClass="max-w-3xl w-full mx-4"
      title={created ? 'Order created' : 'New food order'}
    >
      {created ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-2xl border border-success-border bg-success-bg/50 p-4">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success-fg" strokeWidth={2.2} />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-fg">Order #{created.order_id} is Pending</p>
              <p className="mt-0.5 text-xs text-muted">
                {created.member?.full_name || created.member?.member_id} · {branch ? `${branch.name} (${branch.code})` : branchCode} ·{' '}
                {created.payment_option}
                {created.cycle_name ? ` · ${created.cycle_name}` : ''}
              </p>
              <p className="mt-2 text-lg font-bold tabular-nums text-fg">{money(created.total)}</p>
              {created.interest > 0 && (
                <p className="text-chips text-muted">includes {money(created.interest)} loan interest</p>
              )}
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={reset}>
              New order
            </Button>
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Member */}
          <section className="rounded-2xl border border-line p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Member</h3>
              {member && (
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={X}
                  onClick={() => {
                    setMember(null)
                    setEligibility(null)
                    setQuery('')
                  }}
                >
                  Change
                </Button>
              )}
            </div>

            {member ? (
              <div className="mt-2 space-y-2">
                <div className="rounded-xl bg-subtle/60 px-3 py-2">
                  <p className="text-sm font-semibold text-fg">
                    {member.full_name || 'Member'} · {member.member_id}
                  </p>
                  <p className="text-chips text-muted">{memberLine(member) || 'No branch on record'}</p>
                </div>
                <div className="rounded-xl border border-line bg-subtle/40 px-2.5 py-2">
                  {eligibilityLoading ? (
                    <p className="text-chips text-muted">Checking the member&apos;s limits…</p>
                  ) : eligibility ? (
                    <p className="text-chips text-muted">
                      Savings available <span className="font-semibold text-fg">{money(eligibility.savingsEligible)}</span>
                      {' · '}Loan available <span className="font-semibold text-fg">{money(eligibility.loanEligible)}</span>
                      {eligibility.interest_rate_pct != null ? ` · Loan interest ${eligibility.interest_rate_pct}%` : ''}
                    </p>
                  ) : (
                    <p className="text-chips text-muted">Limits could not be loaded. The order is still checked on submit.</p>
                  )}
                </div>
              </div>
            ) : (
              <div className="relative mt-2">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Staff ID, name or phone"
                  aria-label="Search member"
                  className="w-full rounded-xl border border-line bg-surface py-2 pl-9 pr-9 text-sm text-fg placeholder:text-subtext focus:border-brand focus:outline-none"
                />
                {searching && <Loader2 className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted" />}
                {results.length > 0 && (
                  <ul className="mt-2 max-h-52 divide-y divide-line overflow-y-auto rounded-xl border border-line">
                    {results.map((m) => (
                      <li key={m.member_id}>
                        <button
                          type="button"
                          onClick={() => pickMember(m)}
                          className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-subtle"
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-fg">{m.full_name || m.member_id}</span>
                            <span className="block text-chips text-muted">{memberLine(m)}</span>
                          </span>
                          <span className="text-chips font-semibold text-brand">Select</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {!searching && query.trim().length >= 2 && results.length === 0 && (
                  <p className="mt-2 text-chips text-muted">No member matches “{query.trim()}”.</p>
                )}
              </div>
            )}
          </section>

          {/* Delivery location + department + payment */}
          <section className="grid grid-cols-1 gap-3 rounded-2xl border border-line p-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-subtext" htmlFor="food-order-cycle">
                Cycle
              </label>
              <select
                id="food-order-cycle"
                value={cycleId}
                onChange={(e) => setCycleId(e.target.value)}
                className={inputCls}
              >
                <option value="">Select cycle</option>
                {cycles.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name || c.code}
                    {c.is_active ? ' · active' : ' · closed'}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-subtext" htmlFor="food-order-branch">
                Delivery location
              </label>
              <select
                id="food-order-branch"
                value={branchCode}
                onChange={(e) => setBranchCode(e.target.value)}
                className={inputCls}
              >
                <option value="">Select location</option>
                {branches.map((b) => (
                  <option key={b.code} value={b.code}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-subtext" htmlFor="food-order-dept">
                Department
              </label>
              <select
                id="food-order-dept"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className={inputCls}
              >
                <option value="">Select department</option>
                {departments.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <span className="mb-1 block text-[11px] font-medium text-subtext">Payment</span>
              <div className="flex flex-wrap gap-1.5">
                {PAYMENTS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPayment(p)}
                    className={[
                      'rounded-full border px-3 py-1 text-xs font-medium transition-colors duration-150',
                      payment === p
                        ? 'border-brand bg-brand text-on-accent'
                        : 'border-line bg-surface text-muted hover:border-line-strong hover:text-fg',
                    ].join(' ')}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* Items from the chosen location */}
          <section>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                Items{branch ? ` at ${branch.name}` : ''}
              </h3>
              <div className="relative w-full sm:w-64">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                <input
                  value={itemTerm}
                  onChange={(e) => setItemTerm(e.target.value)}
                  placeholder="Find an item or SKU"
                  aria-label="Find an item"
                  className="w-full rounded-lg border border-line bg-surface py-1.5 pl-8 pr-2 text-xs text-fg placeholder:text-subtext focus:border-brand focus:outline-none"
                />
              </div>
            </div>

            {!branchCode ? (
              <p className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-sm text-muted">
                Choose the cycle and the delivery location first. Their items and prices load after that.
              </p>
            ) : itemsLoading ? (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-line px-3 py-8 text-sm text-muted">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading this location&apos;s items…
              </div>
            ) : filteredItems.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-sm text-muted">
                {items.length === 0
                  ? `This location has no priced items in ${cycleName || 'the selected cycle'}.`
                  : `No item matches “${itemTerm.trim()}”.`}
              </p>
            ) : (
              <div className="max-h-72 overflow-y-auto rounded-xl border border-line">
                <table className="w-full min-w-[420px] text-sm">
                  <thead className="sticky top-0 z-10 border-b border-line bg-subtle/95 text-[11px] uppercase tracking-wide text-muted">
                    <tr>
                      <th className="px-2 py-2 text-left font-semibold">Item</th>
                      <th className="w-24 px-2 py-2 text-right font-semibold">Price</th>
                      <th className="w-20 px-2 py-2 text-center font-semibold">Qty</th>
                      <th className="w-24 px-2 py-2 text-right font-semibold">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filteredItems.map((it) => {
                      const q = qtyValue(qty[it.sku])
                      return (
                        <tr key={it.sku} className={q > 0 ? 'bg-brand/5' : ''}>
                          <td className="px-2 py-1.5">
                            <p className="truncate text-sm font-medium text-fg" title={it.name}>
                              {it.name}
                            </p>
                            <p className="text-chips text-muted">
                              {it.sku}
                              {it.unit ? ` · ${it.unit}` : ''}
                            </p>
                          </td>
                          <td className="px-2 py-1.5 text-right tabular-nums text-fg">{money(it.price)}</td>
                          <td className="px-2 py-1.5">
                            <input
                              value={q > 0 ? String(q) : ''}
                              onChange={(e) => setLine(it.sku, e.target.value.replace(/[^0-9]/g, ''))}
                              inputMode="numeric"
                              placeholder="0"
                              aria-label={`Quantity for ${it.name}`}
                              className={`${inputCls} text-center tabular-nums`}
                            />
                          </td>
                          <td className="px-2 py-1.5 text-right tabular-nums text-fg">{money(q * Number(it.price || 0))}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {error && <div className="rounded-xl border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg">{error}</div>}

          <div className="flex flex-col gap-3 border-t border-line pt-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-chips text-muted">
                {totals.units} item{totals.units === 1 ? '' : 's'}
                {payment === 'Loan' ? ' · order total (principal)' : ' · order total'}
              </p>
              <p className="text-lg font-bold tabular-nums text-fg">{money(totals.principal)}</p>
              {payment === 'Loan' && totals.interest > 0 && (
                <p className="text-chips text-muted">
                  Interest ({totals.rate}%): {money(totals.interest)} · Total {money(totals.total)}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose} disabled={submitting}>
                Cancel
              </Button>
              <Button onClick={submit} loading={submitting} disabled={!member || !cycleId || !branchCode || !department || totals.units <= 0}>
                Create order
              </Button>
            </div>
          </div>
        </div>
      )}
    </DraggableModal>
  )
}
