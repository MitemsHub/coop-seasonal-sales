'use client'

// app/admin/members/page.jsx
// Members Settings — one home for member administration used by every module:
//   • Members Import (moved from the food Import page) with the import log
//   • Member details set/reset — name, phone, and account management
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, FileSpreadsheet, KeyRound, Pencil, RefreshCw, RotateCcw, Search, Trash2, UserRound } from 'lucide-react'
import ProtectedRoute from '../../components/ProtectedRoute'
import DraggableModal from '../../components/DraggableModal'
import Button from '../../components/ui/Button'
import Card from '../../components/ui/Card'
import Input from '../../components/ui/Input'
import Label from '../../components/ui/Label'
import Select from '../../components/ui/Select'
import Badge from '../../components/ui/Badge'
import Skeleton from '../../components/ui/Skeleton'

function MembersImportSection() {
  const [membersFile, setMembersFile] = useState(null)
  const [log, setLog] = useState('')
  const [loading, setLoading] = useState(false)
  // The template pulls in the Excel writer on the first click, which can take a
  // few seconds. Without this the button looked dead until the file appeared.
  const [templateBusy, setTemplateBusy] = useState(false)
  const [schema, setSchema] = useState(null)

  // Fetch the import schema on mount — single source of truth for template columns.
  useEffect(() => {
    fetch('/api/admin/import/members/schema', { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => { if (j?.ok) setSchema(j) })
      .catch(() => {})
  }, [])

  const upload = async () => {
    if (!membersFile) {
      setLog('Please choose a file first.')
      return
    }
    setLoading(true)
    setLog('')
    try {
      const fd = new FormData()
      fd.append('file', membersFile)
      const res = await fetch('/api/admin/import/members', { method: 'POST', body: fd })
      const json = await res.json()
      if (!res.ok || !json.ok) throw new Error(json.error || `Upload failed with status ${res.status}`)
      setLog(JSON.stringify(json, null, 2))
    } catch (e) {
      setLog(`Error: ${e.message}`)
      console.error('Upload error:', e)
    } finally {
      setLoading(false)
    }
  }

  const dlTemplate = async () => {
    if (templateBusy) return
    setTemplateBusy(true)
    // Fetch the schema from the server (single source of truth).
    // Fall back to a hardcoded list if the endpoint is unreachable.
    let headers = ['member_id', 'full_name', 'grade', 'savings', 'loans', 'global_limit']
    let sampleRow = { member_id: 'A12345', full_name: 'John Doe', grade: 'Director', savings: 2000000, loans: 0, global_limit: 40000000 }
    try {
      const res = await fetch('/api/admin/import/members/schema', { cache: 'no-store' })
      const j = await res.json()
      if (j?.ok && j.headers?.length) {
        headers = j.headers
        sampleRow = j.sampleRow
      }
    } catch {}

    try {
      const ExcelJSMod = await import('exceljs')
      const ExcelJS = ExcelJSMod?.default ?? ExcelJSMod
      const wb = new ExcelJS.Workbook()
      const ws = wb.addWorksheet('Members')
      ws.addRow(headers)
      ws.addRow(headers.map((h) => sampleRow[h] ?? ''))
      const buffer = await wb.xlsx.writeBuffer()
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'Members_Template.xlsx'
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setLog(`Error: ${e?.message || 'Could not build the Excel template.'}`)
    } finally {
      setTemplateBusy(false)
    }
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>Members Import</Card.Title>
        <Card.Description>{schema?.description || 'Loading expected columns…'}</Card.Description>
      </Card.Header>
      <Card.Body className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="file"
            accept=".xlsx,.xls"
            onChange={(e) => setMembersFile(e.target.files?.[0] || null)}
            className="w-full sm:flex-1 text-sm p-2 border border-line rounded-lg bg-surface"
          />
          <div className="flex flex-wrap gap-2">
            <Button onClick={upload} loading={loading} disabled={!membersFile} className="flex-1 sm:flex-none">
              Upload Members
            </Button>
            <Button
              variant="secondary"
              leftIcon={FileSpreadsheet}
              onClick={dlTemplate}
              loading={templateBusy}
              disabled={templateBusy}
              className="flex-1 sm:flex-none"
            >
              {templateBusy ? 'Preparing template…' : 'Download Template'}
            </Button>
          </div>
        </div>
        {log && <pre className="whitespace-pre-wrap rounded-lg bg-subtle p-3 text-xs text-fg overflow-x-auto">{log}</pre>}
      </Card.Body>
    </Card>
  )
}

// Display order for the Global limits editor — management hierarchy, not
// alphabetical. Matches the reference list provided by the admin; grades not
// in this list are appended alphabetically at the end.
const GRADE_ORDER = [
  'Deputy Governor',
  'Director',
  'Deputy Director',
  'Assistant Director',
  'Principal Manager',
  'Senior Manager',
  'Manager',
  'Deputy Manager',
  'Assistant Manager',
  'Senior Supervisor 1',
  'Senior Supervisor 2',
  'Supervisor',
  'Senior Clerk',
  'Treasury Assistant',
  'Clerk',
  'Treasury Assistant 1',
  'Drivers',
  'Pensioner',
  'Retiree',
  'Coop Staff',
  'Undefined',
]

function sortGradeLimits(rows) {
  const rank = (grade) => {
    const i = GRADE_ORDER.findIndex((x) => x.toLowerCase() === String(grade).trim().toLowerCase())
    return i === -1 ? GRADE_ORDER.length : i
  }
  return [...rows].sort((a, b) => {
    const d = rank(a.grade) - rank(b.grade)
    if (d !== 0) return d
    return String(a.grade).localeCompare(String(b.grade))
  })
}

function GradeLimitsSection() {
  // Live editor for grade_limits.
  //   annual_limit — kept for reference and future use. Nothing reads it since
  //     the Exhibition moved to five times savings, but it is deliberately
  //     retained, not deleted.
  //   global_limit — the per-grade loan ceiling used by Food, the Exhibition
  //     (five times savings, never above this) and the global limits, and by
  //     the member import when a global_limit cell is blank.
  const [limits, setLimits] = useState([])
  const [drafts, setDrafts] = useState({}) // grade → { annual_limit?, global_limit? }
  const [editing, setEditing] = useState({}) // grade → row open while true
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setMsg('')
    try {
      const res = await fetch('/api/admin/grade-limits', { cache: 'no-store' })
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Failed to load grade limits')
      setLimits(sortGradeLimits(json.limits || []))
      setDrafts({})
    } catch (e) {
      setMsg(e.message || 'Failed to load grade limits')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const dirtyRows = Object.keys(drafts)
  const dirty = dirtyRows.length > 0

  const setField = (grade, key, value) =>
    setDrafts((d) => ({ ...d, [grade]: { ...d[grade], [key]: value } }))

  // Clear no-op / invalid edits so only real changes get saved
  const clearNoOp = (grade, key) => {
    const current = limits.find((x) => x.grade === grade)
    setDrafts((d) => {
      const row = d[grade]
      if (!row) return d
      const next = { ...row }
      const raw = next[key]
      const n = Number(raw)
      if (
        raw === undefined ||
        raw === '' ||
        !Number.isFinite(n) ||
        n < 0 ||
        !Number.isInteger(n) ||
        n === Number(current?.[key] ?? 0)
      ) {
        delete next[key]
      }
      const merged = { ...d }
      if (Object.keys(next).length) merged[grade] = next
      else delete merged[grade]
      return merged
    })
  }

  const save = async () => {
    setSaving(true)
    setMsg('')
    try {
      const updates = dirtyRows
        .map((grade) => {
          const row = drafts[grade] || {}
          const u = { grade }
          if (row.annual_limit !== undefined && row.annual_limit !== '') u.annual_limit = Number(row.annual_limit)
          if (row.global_limit !== undefined && row.global_limit !== '') u.global_limit = Number(row.global_limit)
          return u
        })
        .filter((u) => Object.keys(u).length > 1)
      if (!updates.length) {
        setDrafts({})
        setMsg('No changes to save')
        setTimeout(() => setMsg(''), 4000)
        return
      }
      const res = await fetch('/api/admin/grade-limits', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates }),
      })
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Failed to save')
      await load()
      setMsg(`Saved — ${updates.length} grade${updates.length === 1 ? '' : 's'} updated.`)
      setTimeout(() => setMsg(''), 4000)
    } catch (e) {
      setMsg(e.message || 'Failed to save')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>Global limits</Card.Title>
        <Card.Description>
          Global limit is the per-grade ceiling: Food caps at it, the Exhibition lends five times savings without
          going above it, and new member imports with a blank global_limit use it. The annual column is kept for
          reference — nothing reads it at the moment.
        </Card.Description>
      </Card.Header>
      <Card.Body className="space-y-3">
        {loading ? (
          <div className="space-y-2">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-9 w-full rounded-lg" />
            ))}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-[1fr_auto] gap-2 rounded-lg bg-subtle px-3 py-2 text-xs font-semibold uppercase tracking-wider text-muted">
              <span>Grade</span>
              <div className="flex items-center gap-1.5">
                <span className="w-28 text-right sm:w-36">Annual (₦)</span>
                <span className="w-28 text-right sm:w-36">Global limit (₦)</span>
                <span className="w-8" aria-hidden="true" />
              </div>
            </div>
            <div className="divide-y divide-line max-h-96 overflow-y-auto rounded-xl border border-line">
              {limits.map((g) => {
                const rowDraft = drafts[g.grade] || {}
                const annualChanged = rowDraft.annual_limit != null && Number(rowDraft.annual_limit) !== Number(g.annual_limit ?? 0)
                const loanChanged = rowDraft.global_limit != null && Number(rowDraft.global_limit) !== Number(g.global_limit ?? 0)
                const changed = annualChanged || loanChanged
                const isOpen = Boolean(editing[g.grade])
                return (
                  <div
                    key={g.grade}
                    className={`grid grid-cols-[1fr_auto] items-center gap-2 px-3 py-1.5 ${changed ? 'bg-brand-subtle/40' : ''}`}
                  >
                    <span className="text-sm text-fg">{g.grade}{g.category ? <span className="ml-2 text-xs text-muted">· {g.category}</span> : null}</span>
                    {isOpen ? (
                      <div className="flex items-center gap-1.5">
                        <Input
                          type="number"
                          min="0"
                          step="1"
                          className="w-28 text-right sm:w-36"
                          aria-label={`${g.grade} annual limit`}
                          value={rowDraft.annual_limit != null ? rowDraft.annual_limit : (g.annual_limit ?? 0)}
                          onChange={(e) => setField(g.grade, 'annual_limit', e.target.value)}
                          onBlur={() => clearNoOp(g.grade, 'annual_limit')}
                        />
                        <Input
                          autoFocus
                          type="number"
                          min="0"
                          step="1"
                          className="w-28 text-right sm:w-36"
                          aria-label={`${g.grade} default loan limit`}
                          value={rowDraft.global_limit != null ? rowDraft.global_limit : (g.global_limit ?? 0)}
                          onChange={(e) => setField(g.grade, 'global_limit', e.target.value)}
                          onBlur={() => clearNoOp(g.grade, 'global_limit')}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            clearNoOp(g.grade, 'annual_limit')
                            clearNoOp(g.grade, 'global_limit')
                            setEditing((e) => ({ ...e, [g.grade]: false }))
                          }}
                          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-brand hover:bg-subtle"
                          aria-label={`Done editing ${g.grade}`}
                          title="Done"
                        >
                          <Check className="h-4 w-4" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <span className="w-28 text-right text-sm tabular-nums text-fg sm:w-36">
                          {Number(annualChanged ? rowDraft.annual_limit : g.annual_limit ?? 0).toLocaleString()}
                        </span>
                        <span className="w-28 text-right text-sm tabular-nums text-fg sm:w-36">
                          {Number(loanChanged ? rowDraft.global_limit : g.global_limit ?? 0).toLocaleString()}
                        </span>
                        <button
                          type="button"
                          onClick={() => setEditing((e) => ({ ...e, [g.grade]: true }))}
                          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-fg"
                          aria-label={`Edit limits for ${g.grade}`}
                          title="Edit limits"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
              {limits.length === 0 && (
                <p className="px-4 py-5 text-center text-sm text-muted">No grades found.</p>
              )}
            </div>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <p className="text-xs text-muted">
                {dirty ? `${dirtyRows.length} grade${dirtyRows.length === 1 ? '' : 's'} with pending changes` : 'All graded limits saved'}
              </p>
              <div className="flex gap-2">
                <Button variant="secondary" leftIcon={RefreshCw} onClick={load} loading={loading} disabled={loading}>
                  Refresh
                </Button>
                <Button onClick={save} loading={saving} disabled={!dirty || saving}>
                  Save changes
                </Button>
              </div>
            </div>
          </>
        )}
        {!!msg && (
          <div
            className={`rounded-lg border px-3 py-2 text-sm ${
              msg.startsWith('Saved')
                ? 'border-success-border bg-success-bg text-success-fg'
                : 'border-danger-border bg-danger-bg text-danger-fg'
            }`}
          >
            {msg}
          </div>
        )}
      </Card.Body>
    </Card>
  )
}

const fmtBalance = (v) => (v == null ? '—' : `₦${Number(v || 0).toLocaleString()}`)
const fmtHistoryWhen = (iso) => {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return '—'
  }
}

function MemberLookupSection() {
  const [q, setQ] = useState('')
  const [results, setResults] = useState(null) // null = not searched
  // Identifies the newest lookup so a slower, older one cannot overwrite it.
  const searchRequestRef = useRef(0)
  const [searching, setSearching] = useState(false)
  const [msg, setMsg] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [member, setMember] = useState(null)
  const [fullName, setFullName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [savings, setSavings] = useState('')
  const [loans, setLoans] = useState('')
  // Status (grade) dropdown — the member's loan ceiling follows their grade
  const [gradeSel, setGradeSel] = useState('')
  const [gradeOptions, setGradeOptions] = useState([])
  const [gradeLoading, setGradeLoading] = useState(true)
  const [portalEnabled, setPortalEnabled] = useState(true)
  const [hasPassword, setHasPassword] = useState(false)
  const [hasAuth, setHasAuth] = useState(false)
  // Inline set/reset portal password sub-modal (pensioners)
  const [pwOpen, setPwOpen] = useState(false)
  const [pwPassword, setPwPassword] = useState('')
  const [pwConfirm, setPwConfirm] = useState('')
  const [pwError, setPwError] = useState('')
  const [pwSaving, setPwSaving] = useState(false)
  const [saving, setSaving] = useState(false)
  // Savings/loan balance trail for the member currently being edited.
  const [historyRows, setHistoryRows] = useState([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const debounceRef = useRef(null)

  // Load the status list (grade_limits) once — the dropdown shows each grade
  // with its default loan ceiling, and saving a grade applies that ceiling.
  useEffect(() => {
    let alive = true
    fetch('/api/admin/grade-limits', { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => { if (alive && j?.ok) setGradeOptions(sortGradeLimits(j.limits || [])) })
      .catch(() => {})
      .finally(() => { if (alive) setGradeLoading(false) })
    return () => { alive = false }
  }, [])

  const search = useCallback(async (term) => {
    if (String(term || '').trim().length < 2) {
      // Clearing the box abandons any lookup still running.
      searchRequestRef.current += 1
      setResults([])
      return
    }
    // Two terms can be in flight at once; only the newest may write results,
    // or a slow answer for an earlier term lands under what is in the box now.
    const request = (searchRequestRef.current += 1)
    setSearching(true)
    setMsg('')
    try {
      const res = await fetch(`/api/admin/members/search?q=${encodeURIComponent(String(term).trim())}`, { cache: 'no-store' })
      const json = await res.json()
      if (request !== searchRequestRef.current) return
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Search failed')
      setResults(json.members || [])
    } catch (e) {
      if (request !== searchRequestRef.current) return
      setMsg(e.message || 'Search failed')
      setResults([])
    } finally {
      if (request === searchRequestRef.current) setSearching(false)
    }
  }, [])

  const onSearchInput = (value) => {
    setQ(value)
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => search(value), 300)
  }

  const loadHistory = useCallback(async (memberId) => {
    if (!memberId) return
    setHistoryLoading(true)
    setHistoryError('')
    try {
      const res = await fetch(`/api/admin/members/history?member_id=${encodeURIComponent(memberId)}&limit=10`, { cache: 'no-store' })
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not load balance history')
      setHistoryRows(json.events || [])
    } catch (e) {
      setHistoryError(e?.message || 'Could not load balance history')
      setHistoryRows([])
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  const openEdit = (m) => {
    setMember(m)
    setFullName(m.full_name || '')
    setPhone(m.phone || '')
    setEmail(m.email || '')
    setSavings(m.savings != null && m.savings !== '' ? String(m.savings) : '')
    setLoans(m.loans != null && m.loans !== '' ? String(m.loans) : '')
    setGradeSel(m.grade || '')
    setPortalEnabled(m.portal_enabled !== false)
    setHasPassword(Boolean(m.has_password))
    setHasAuth(Boolean(m.has_auth))
    setMsg('')
    setModalOpen(true)
    loadHistory(m.member_id)
  }

  // Delete the member's email (Supabase Auth) sign-up state —
  // POST /api/admin/members/delete-auth. After this the member signs up
  // again with a fresh OTP and can choose a new password.
  const deleteAuth = async () => {
    if (!member) return
    const ok = window.confirm(
      `Delete the email sign-up state for ${member.full_name || member.member_id} (${member.member_id})?\n\nTheir current email password stops working. They then sign up again with a fresh OTP code sent to their email on file, and choose a new password. Use this when they cannot remember their password and the reset email does not arrive.`
    )
    if (!ok) return
    setSaving(true)
    setMsg('')
    try {
      const res = await fetch('/api/admin/members/delete-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ member_id: member.member_id }),
      })
      const json = await res.json()
      if (!res.ok || !json.ok) throw new Error(json.error || 'Failed to delete sign-up state')
      setHasAuth(false)
      setModalOpen(false)
      search(q)
    } catch (e) {
      setMsg(e.message || 'Failed to delete sign-up state')
    } finally {
      setSaving(false)
    }
  }

  // Portal password set/reset — POST /api/admin/members/set-password
  // (server-side this endpoint only accepts "P"-prefixed pensioner accounts,
  // matching the local-password sign-in flow).
  const submitPw = async () => {
    if (!member) return
    if (pwPassword.length < 6) {
      setPwError('Password must be at least 6 characters')
      return
    }
    if (pwPassword !== pwConfirm) {
      setPwError('Passwords do not match')
      return
    }
    setPwSaving(true)
    setPwError('')
    try {
      const res = await fetch('/api/admin/members/set-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ member_id: member.member_id, password: pwPassword }),
      })
      const json = await res.json()
      if (!res.ok || !json.ok) throw new Error(json.error || 'Failed to set password')
      setHasPassword(true)
      setPwOpen(false)
      setPwPassword('')
      setPwConfirm('')
      setMsg('')
      // Refresh the list so the status line reflects the new state
      search(q)
    } catch (e) {
      setPwError(e.message)
    } finally {
      setPwSaving(false)
    }
  }

  const save = async () => {
    setSaving(true)
    setMsg('')
    try {
      const payload = { member_id: member.member_id }
      if (fullName.trim() && fullName.trim() !== member.full_name) payload.full_name = fullName.trim()
      if (phone.trim() !== member.phone) payload.phone = phone.trim()
      const emailVal = email.trim().toLowerCase()
      if (emailVal !== (member.email || '').toLowerCase()) payload.email = emailVal
      const numField = (v, cur) => {
        if (String(v ?? '').trim() === '') return null
        const n = Number(v)
        if (!Number.isFinite(n) || n < 0) throw new Error('Savings and loans must be non-negative numbers')
        return n
      }
      const savingsVal = numField(savings, member.savings)
      if (savingsVal != null && savingsVal !== Number(member.savings || 0)) payload.savings = savingsVal
      const loansVal = numField(loans, member.loans)
      if (loansVal != null && loansVal !== Number(member.loans || 0)) payload.loans = loansVal
      // Only send the status when it actually changed — the server applies
      // the new grade's default limit along with it.
      if (gradeSel && gradeSel.trim().toLowerCase() !== String(member.grade || '').trim().toLowerCase()) payload.grade = gradeSel
      if (portalEnabled !== (member.portal_enabled !== false)) payload.portal_enabled = portalEnabled
      if (Object.keys(payload).length === 1) {
        setMsg('Nothing to update — make a change and try again.')
        return
      }
      const res = await fetch('/api/admin/members/update', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Failed to update')
      setMsg('')
      setModalOpen(false)
      search(q)
    } catch (e) {
      setMsg(e.message || 'Failed to update')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>Member details</Card.Title>
        <Card.Description>Look up a member and edit their name, phone, email, savings, loans or status.</Card.Description>
      </Card.Header>
      <Card.Body className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <Input value={q} onChange={(e) => onSearchInput(e.target.value)} placeholder="Search by staff ID, name or phone… (min 2 characters)" className="pl-9" />
        </div>

        {!!msg && <div className="rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg">{msg}</div>}

        {searching ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-12 w-full rounded-lg" />
            ))}
          </div>
        ) : results !== null && results.length === 0 ? (
          <p className="rounded-lg bg-subtle px-4 py-5 text-center text-sm text-muted">No members found.</p>
        ) : (
          <div className="divide-y divide-line rounded-xl border border-line">
            {(results || []).map((m) => (
              <div key={m.member_id} className="flex items-center gap-3 px-4 py-3">
                <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-subtle text-brand">
                  <UserRound className="h-4 w-4" strokeWidth={2} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-fg">
                    {m.full_name || m.member_id}
                    {m.member_id?.toUpperCase?.().startsWith?.('P') && (
                      <span className={`ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${m.has_password ? 'bg-success-bg text-success-fg' : 'bg-subtle text-muted'}`}>
                        {m.has_password ? 'PW set' : 'No PW'}
                      </span>
                    )}
                    {m.portal_enabled === false && (
                      <span className="ml-2 inline-flex items-center rounded-full bg-danger-bg px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-danger-fg">
                        No portal access
                      </span>
                    )}
                  </p>
                  <p className="text-chips text-muted">
                    {m.member_id}{m.grade ? ` · ${m.grade}` : ''} · {m.branch_name || '—'} · {m.phone || 'no phone'} · savings ₦{Number(m.savings || 0).toLocaleString()} · loans ₦{Number(m.loans || 0).toLocaleString()}
                  </p>
                </div>
                <Button size="sm" variant="secondary" leftIcon={Pencil} onClick={() => openEdit(m)}>
                  Edit
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card.Body>

      <DraggableModal open={modalOpen} onClose={() => setModalOpen(false)} title={`Edit member · ${member?.member_id || ''}`}>
        <div className="space-y-4">
          {member && (
            <div className="rounded-lg bg-subtle px-3 py-2 text-sm">
              <p className="font-semibold text-fg">{member.full_name || member.member_id}</p>
              <p className="text-xs text-muted">{member.grade ? `${member.grade} · ` : ''}{member.branch_name || '—'} · savings ₦{Number(member.savings || 0).toLocaleString()} · loans ₦{Number(member.loans || 0).toLocaleString()} · limit ₦{Number(member.global_limit || 0).toLocaleString()}</p>
            </div>
          )}
          <div>
            <Label htmlFor="m-full-name">Full name</Label>
            <Input id="m-full-name" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Member name" />
          </div>
          <div>
            <Label htmlFor="m-phone">Phone number</Label>
            <Input id="m-phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="e.g. 0803 123 4567" />
          </div>
          <div>
            <Label htmlFor="m-email">Email address</Label>
            <Input id="m-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="member@example.com" />
            <p className="mt-1 text-[11px] text-muted">Required for member auth signup — OTP will be sent to this email.</p>
          </div>
          {/* Email (OTP) sign-up state — delete it so the member can
              sign up again and pick a fresh password when the reset flow
              is not an option (lost mailbox access, missing emails). */}
          <div className="rounded-lg border border-line bg-subtle px-3 py-3">
            <Label htmlFor="m-auth-state">Email sign-up state</Label>
            <div className="mt-1 flex items-center justify-between gap-3">
              <p className="flex min-w-0 items-center gap-2 text-[11px] text-muted">
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted" />
                {hasAuth
                  ? 'Member has completed email sign-up and signs in with their email password (or OTP).'
                  : 'No email sign-up on file — the member needs to complete sign-up (OTP) first.'}
              </p>
              <Button
                id="m-auth-state"
                size="sm"
                variant="secondary"
                leftIcon={Trash2}
                onClick={deleteAuth}
                disabled={!hasAuth || saving}
              >
                Delete sign-up state
              </Button>
            </div>
            {hasAuth && (
              <p className="mt-2 text-[11px] text-muted">
                Forgotten their password and the reset email is not arriving? Delete the sign-up state — the member can then sign up again with a fresh OTP and choose a new password.
              </p>
            )}
          </div>
          <div className="rounded-lg border border-line bg-subtle px-3 py-3">
            <Label htmlFor="m-portal-pw">Portal password</Label>
            {member?.member_id?.toUpperCase?.().startsWith('P') ? (
              <div className="mt-1 flex items-center justify-between gap-3">
                <p className="flex min-w-0 items-center gap-2 text-[11px] text-muted">
                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted" />
                  {hasPassword
                    ? 'Password is set. To reset it (e.g. forgotten), enter a new one below — it replaces the old password immediately.'
                    : 'No password yet — the member can create one themselves on their first portal sign-in, or set one here.'}
                </p>
                <Button
                  id="m-portal-pw"
                  size="sm"
                  variant="secondary"
                  leftIcon={KeyRound}
                  onClick={() => { setPwPassword(''); setPwConfirm(''); setPwError(''); setPwOpen(true) }}
                  disabled={saving || pwSaving}
                >
                  {hasPassword ? 'Reset password' : 'Set password'}
                </Button>
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-muted">
                This member signs in by email — password changes go through the email reset flow, not here.
              </p>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="m-savings">Savings (₦)</Label>
              <Input id="m-savings" type="number" min="0" step="0.01" value={savings} onChange={(e) => setSavings(e.target.value)} placeholder="e.g. 2000000" />
            </div>
            <div>
              <Label htmlFor="m-loans">Loans (₦)</Label>
              <Input id="m-loans" type="number" min="0" step="0.01" value={loans} onChange={(e) => setLoans(e.target.value)} placeholder="e.g. 500000" />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="m-grade">Status</Label>
              <Select
                id="m-grade"
                value={gradeSel}
                onChange={(e) => setGradeSel(e.target.value)}
                disabled={gradeLoading || saving}
                placeholder={gradeLoading ? 'Loading statuses…' : '— select status —'}
              >
                {/* A grade that drifted off the list still shows as the current value */}
                {gradeSel && !gradeOptions.some((g) => g.grade.toLowerCase() === gradeSel.toLowerCase()) && (
                  <option value={gradeSel}>{gradeSel} (current)</option>
                )}
                {gradeOptions.map((g) => (
                  <option key={g.grade} value={g.grade}>
                    {g.grade} — ₦{Number(g.global_limit || 0).toLocaleString()}
                  </option>
                ))}
              </Select>
              <p className="mt-1 text-[11px] text-muted">
                The member's loan ceiling follows their status. Saving a new status sets their Global limit to that status's default — applied everywhere the limit is checked (shop, eligibility, RAM orders). Edit the defaults in the Global limits section above.
              </p>
              {(() => {
                const sel = gradeOptions.find((g) => g.grade.toLowerCase() === String(gradeSel || '').trim().toLowerCase())
                const changed = sel && String(gradeSel || '').trim().toLowerCase() !== String(member?.grade || '').trim().toLowerCase()
                return changed ? (
                  <p className="mt-1 text-[11px] font-medium text-fg">
                    Saving sets the loan ceiling to ₦{Number(sel.global_limit || 0).toLocaleString()} (was ₦{Number(member?.global_limit || 0).toLocaleString()}).
                  </p>
                ) : null
              })()}
            </div>
          </div>
          {/* Balance history — savings/loan changes with old and new values,
              who made them and which screen they came from. */}
          <div className="rounded-lg border border-line bg-subtle px-3 py-3">
            <div className="flex items-center justify-between gap-2">
              <Label>Balance history</Label>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => loadHistory(member?.member_id)}
                disabled={historyLoading}
              >
                Refresh
              </Button>
            </div>
            {historyLoading ? (
              <p className="mt-1 text-[11px] text-muted">Loading…</p>
            ) : historyError ? (
              <p className="mt-1 text-[11px] text-danger-fg">{historyError}</p>
            ) : historyRows.length === 0 ? (
              <p className="mt-1 text-[11px] text-muted">
                No recorded changes yet — savings and loan edits will appear here.
              </p>
            ) : (
              <ul className="mt-2 space-y-2">
                {historyRows.map((h) => {
                  const savingsChanged = Number(h.old_savings ?? 0) !== Number(h.new_savings ?? 0)
                  const loansChanged = Number(h.old_loans ?? 0) !== Number(h.new_loans ?? 0)
                  return (
                    <li key={h.id} className="rounded-md border border-line bg-surface px-2 py-1.5">
                      <div className="text-xs text-fg">
                        {savingsChanged && (
                          <div>
                            Savings: {fmtBalance(h.old_savings)} → <span className="font-medium">{fmtBalance(h.new_savings)}</span>
                          </div>
                        )}
                        {loansChanged && (
                          <div>
                            Loans: {fmtBalance(h.old_loans)} → <span className="font-medium">{fmtBalance(h.new_loans)}</span>
                          </div>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted">
                        {fmtHistoryWhen(h.changed_at)} · {h.changed_by || 'admin'} · {h.source || '—'}
                        {h.note ? ` · ${h.note}` : ''}
                      </p>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-subtle px-3 py-3">
            <div className="min-w-0">
              <Label htmlFor="m-portal-toggle">Portal access</Label>
              <p className="text-[11px] text-muted">
                {portalEnabled
                  ? 'Member can sign in and use the member portal.'
                  : 'Excluded — member is invisible to the portal and cannot sign in.'}
              </p>
            </div>
            <button
              id="m-portal-toggle"
              type="button"
              role="switch"
              aria-checked={portalEnabled}
              disabled={saving}
              onClick={() => {
                if (portalEnabled) {
                  const ok = window.confirm(
                    `Exclude ${member?.full_name || member?.member_id || 'this member'} (${member?.member_id || ''}) from the portal? They will no longer be able to sign in. You can re-enable them from the Excluded members tab.`
                  )
                  if (!ok) return
                }
                setPortalEnabled((v) => !v)
              }}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                portalEnabled ? 'bg-brand' : 'bg-line'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                  portalEnabled ? 'translate-x-[22px]' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
          {!!msg && <div className="rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg">{msg}</div>}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={save} loading={saving}>
              Save changes
            </Button>
          </div>
        </div>
      </DraggableModal>

      {/* Set/reset portal password sub-modal (pensioners only) */}
      {pwOpen && (
        <DraggableModal
          open={pwOpen}
          onClose={() => { if (!pwSaving) setPwOpen(false) }}
          title={`Portal password · ${member?.member_id || ''}`}
        >
          <div className="space-y-4">
            <p className="rounded-lg bg-subtle px-3 py-2 text-xs text-muted">
              No email needed — {member?.full_name || member?.member_id} signs in with their Staff ID + this password.{hasPassword ? ' The password they use now will stop working as soon as you save.' : ''} Share it with them securely (in person or by phone).
            </p>
            <div>
              <Label htmlFor="m-pw">New password</Label>
              <Input id="m-pw" type="password" value={pwPassword} onChange={(e) => setPwPassword(e.target.value)} placeholder="Min. 6 characters" autoFocus />
            </div>
            <div>
              <Label htmlFor="m-pw-confirm">Confirm password</Label>
              <Input id="m-pw-confirm" type="password" value={pwConfirm} onChange={(e) => setPwConfirm(e.target.value)} placeholder="Repeat the password" />
            </div>
            {pwError && (
              <div className="rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg">{pwError}</div>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={() => setPwOpen(false)} disabled={pwSaving}>
                Cancel
              </Button>
              <Button onClick={submitPw} loading={pwSaving} disabled={pwPassword.length < 6 || pwPassword !== pwConfirm}>
                Save password
              </Button>
            </div>
          </div>
        </DraggableModal>
      )}
    </Card>
  )
}

// Members currently excluded from the portal (portal_enabled = false) with a
// search filter, tick-any-row selection, and one-click re-enable.
function ExcludedMembersSection() {
  const [rows, setRows] = useState(null) // null = loading
  const [q, setQ] = useState('')
  const [msg, setMsg] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('') // per-row button
  const [bulkBusy, setBulkBusy] = useState(false)
  const [selected, setSelected] = useState({}) // member_id → true

  const load = useCallback(async () => {
    setLoading(true)
    setMsg('')
    try {
      const res = await fetch('/api/admin/members/excluded', { cache: 'no-store' })
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Failed to load excluded members')
      setRows(json.members || [])
      setSelected({})
    } catch (e) {
      setMsg(e.message || 'Failed to load excluded members')
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const reEnable = async (ids, opts = {}) => {
    const list = Array.isArray(ids) ? ids : [ids]
    if (!list.length || (opts.confirm && list.length > 20 && !window.confirm(`Re-enable ${list.length} members? They will be able to sign in again immediately.`))) return
    if (list.length === 1) setBusyId(list[0])
    else setBulkBusy(true)
    setMsg('')
    try {
      const res = await fetch('/api/admin/members/excluded', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(list.length === 1 ? { member_id: list[0] } : { ids: list }),
      })
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Failed to re-enable')
      setRows((r) => (r || []).filter((m) => !list.includes(m.member_id)))
      setSelected((s) => {
        const next = { ...s }
        for (const id of list) delete next[id]
        return next
      })
      setMsg(`Re-enabled ${json.enabled ?? list.length} member${(json.enabled ?? list.length) === 1 ? '' : 's'} — they can sign in again.`)
      setTimeout(() => setMsg(''), 5000)
    } catch (e) {
      setMsg(e.message || 'Failed to re-enable')
    } finally {
      setBusyId('')
      setBulkBusy(false)
    }
  }

  const term = q.trim().toLowerCase()
  const filtered = (rows || []).filter(
    (m) => !term || m.member_id.toLowerCase().includes(term) || (m.full_name || '').toLowerCase().includes(term) || (m.email || '').toLowerCase().includes(term)
  )
  const selectedIds = filtered.filter((m) => selected[m.member_id]).map((m) => m.member_id)
  const allShownSelected = filtered.length > 0 && filtered.every((m) => selected[m.member_id])

  return (
    <Card>
      <Card.Header>
        <Card.Title>Excluded members</Card.Title>
        <Card.Description>
          Members not in the portal cohort — they cannot sign in and don't receive portal emails. Tick rows to re-enable several at once.
        </Card.Description>
      </Card.Header>
      <Card.Body className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by ID, name or email…" />
          <Button variant="secondary" leftIcon={RefreshCw} onClick={load} loading={loading} disabled={loading} className="shrink-0">
            Refresh
          </Button>
        </div>

        {!!msg && (
          <div
            className={`rounded-lg border px-3 py-2 text-sm ${
              msg.startsWith('Re-enabled')
                ? 'border-success-border bg-success-bg text-success-fg'
                : 'border-danger-border bg-danger-bg text-danger-fg'
            }`}
          >
            {msg}
          </div>
        )}

        {loading ? (
          <div className="space-y-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-10 w-full rounded-lg" />
            ))}
          </div>
        ) : (rows || []).length === 0 ? (
          <p className="rounded-lg bg-subtle px-4 py-5 text-center text-sm text-muted">No excluded members — everyone is in the portal.</p>
        ) : (
          <div>
            <div className="flex items-center justify-between gap-3 rounded-t-xl border border-line bg-subtle px-3 py-2">
              <label className="flex items-center gap-2 text-xs font-medium text-muted">
                <input
                  type="checkbox"
                  checked={allShownSelected}
                  onChange={(e) =>
                    setSelected(() => {
                      if (e.target.checked) {
                        const next = {}
                        for (const m of filtered) next[m.member_id] = true
                        return next
                      }
                      return {}
                    })
                  }
                  className="h-4 w-4 rounded border-line accent-brand"
                />
                Select all shown ({filtered.length})
              </label>
              <Button
                size="sm"
                leftIcon={RotateCcw}
                onClick={() => reEnable(selectedIds, { confirm: true })}
                loading={bulkBusy}
                disabled={!selectedIds.length || bulkBusy}
              >
                Re-enable selected ({selectedIds.length})
              </Button>
            </div>
            <div className="divide-y divide-line max-h-96 overflow-y-auto rounded-b-xl border border-t-0 border-line">
              {filtered.map((m) => (
                <div key={m.member_id} className="flex items-center gap-3 px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={Boolean(selected[m.member_id])}
                    onChange={(e) => setSelected((s) => ({ ...s, [m.member_id]: e.target.checked }))}
                    className="h-4 w-4 shrink-0 rounded border-line accent-brand"
                    aria-label={`Select ${m.member_id}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-fg">
                      {m.full_name || m.member_id}
                      <span className="ml-2 text-xs font-normal text-muted">{m.member_id}</span>
                    </p>
                    <p className="text-chips text-muted">
                      {m.grade || '—'} · {m.email || 'no email'} · savings ₦{Number(m.savings || 0).toLocaleString()}
                    </p>
                  </div>
                  <Button size="sm" variant="secondary" leftIcon={RotateCcw} loading={busyId === m.member_id} onClick={() => reEnable([m.member_id])}>
                    Re-enable
                  </Button>
                </div>
              ))}
              {filtered.length === 0 && (
                <p className="px-4 py-5 text-center text-sm text-muted">No members match “{q}”.</p>
              )}
            </div>
          </div>
        )}
      </Card.Body>
    </Card>
  )
}

function MembersSettingsContent() {
  const [tab, setTab] = useState('members')
  return (
    <div className="p-3 sm:p-4 md:p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-h2 font-bold tracking-tight text-fg">Members Settings</h1>
          <p className="text-sm text-muted">Member administration — imports, details and account management in one place.</p>
        </div>
      </div>
      <div className="flex gap-1 border-b border-line">
        {[
          { id: 'members', label: 'Members' },
          { id: 'excluded', label: 'Excluded members' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`relative -mb-px inline-flex items-center border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
              tab === t.id ? 'border-brand text-brand' : 'border-transparent text-muted hover:text-fg'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'members' ? (
        <>
          <MembersImportSection />
          <MemberLookupSection />
          <GradeLimitsSection />
        </>
      ) : (
        <ExcludedMembersSection />
      )}
    </div>
  )
}

export default function MembersSettingsPage() {
  return (
    <ProtectedRoute allowedRoles={['admin']}>
      <MembersSettingsContent />
    </ProtectedRoute>
  )
}
