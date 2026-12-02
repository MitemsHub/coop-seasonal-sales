'use client'

// app/admin/exhibition/RemindUnconfirmedButton.jsx
// "Remind unconfirmed" on the Approved queue.
//
// Sends every member whose order is approved but never confirmed a bell note and
// an email, one member per request so a slow mailbox cannot time out the whole
// batch. The list is fetched first, so the desk sees how many members and how
// much money it is about to chase before anything is sent; whoever was already
// reminded today is listed but skipped.
//
// Closing the dialog stops the run: the members already sent keep their
// reminder, and clicking again resumes from the ones left.
import { useCallback, useEffect, useRef, useState } from 'react'
import { BellRing, Mail } from 'lucide-react'
import DraggableModal from '../../components/DraggableModal'

const naira = (v) =>
  new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 0 }).format(
    Number(v || 0)
  )

async function readJson(res, label) {
  const ct = res.headers.get('content-type') || ''
  if (!ct.includes('application/json')) {
    throw new Error(`Unexpected response from ${label} (${res.status})`)
  }
  return res.json()
}

export default function RemindUnconfirmedButton({ cycleFilter = '' }) {
  const [open, setOpen] = useState(false)
  const [phase, setPhase] = useState('idle') // idle | loading | ready | running | done
  const [plan, setPlan] = useState(null)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState({ done: 0, total: 0, sent: 0, failed: 0 })
  const [failures, setFailures] = useState([])
  const stopRef = useRef(false)

  const close = useCallback(() => {
    stopRef.current = true
    setOpen(false)
    setPhase('idle')
    setPlan(null)
    setError('')
    setFailures([])
    setProgress({ done: 0, total: 0, sent: 0, failed: 0 })
  }, [])

  const load = useCallback(async () => {
    setOpen(true)
    setPhase('loading')
    setError('')
    setFailures([])
    try {
      const qs = cycleFilter ? `?cycle_id=${encodeURIComponent(cycleFilter)}` : ''
      const res = await fetch(`/api/admin/exhibition/orders/remind-unconfirmed${qs}`, { cache: 'no-store' })
      const json = await readJson(res, 'the reminder list')
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not load the reminder list')
      setPlan(json)
      setPhase('ready')
    } catch (e) {
      setError(e?.message || 'Could not load the reminder list')
      setPhase('ready')
    }
  }, [cycleFilter])

  const run = useCallback(async () => {
    if (!plan?.members?.length) return
    stopRef.current = false
    const targets = plan.members.filter((m) => !m.reminded_today)
    setPhase('running')
    setFailures([])
    setProgress({ done: 0, total: targets.length, sent: 0, failed: 0 })

    let sent = 0
    let failed = 0
    for (let i = 0; i < targets.length; i += 1) {
      if (stopRef.current) break
      const member = targets[i]
      try {
        const res = await fetch('/api/admin/exhibition/orders/remind-unconfirmed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cycle_id: plan.cycle?.id, member_id: member.member_id }),
        })
        const json = await readJson(res, 'the reminder')
        if (!res.ok || !json?.ok) {
          failed += 1
          setFailures((prev) => [...prev, `${member.member_id} — ${json?.error || `failed (${res.status})`}`])
        } else {
          sent += 1
        }
      } catch (e) {
        failed += 1
        setFailures((prev) => [...prev, `${member.member_id} — ${e?.message || 'failed'}`])
      }
      setProgress({ done: i + 1, total: targets.length, sent, failed })
      // The mailbox takes one message at a time; the API says how far apart.
      if (i < targets.length - 1 && !stopRef.current) {
        await new Promise((r) => setTimeout(r, Number(plan.interval_ms || 4000)))
      }
    }
    setPhase('done')
  }, [plan])

  // Escape/backdrop closes the dialog; stop the loop so a closed dialog is not
  // still quietly mailing people.
  useEffect(() => () => { stopRef.current = true }, [])

  // The figures describe the members this click will actually write to. The ones
  // already reminded today are skipped, so totalling the whole list overstated
  // what the button is about to do.
  const targets = (plan?.members || []).filter((m) => !m.reminded_today)
  const toSend = targets.length
  const toSendOrders = targets.reduce((n, m) => n + m.orders, 0)
  const toSendAmount = targets.reduce((n, m) => n + m.amount, 0)
  const skipped = plan?.reminded_today ?? 0
  const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0

  return (
    <>
      <button
        type="button"
        onClick={load}
        disabled={phase === 'running'}
        className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-fg transition-colors duration-200 ease-sakani hover:bg-subtle disabled:opacity-50"
        title="Email and bell-notify every member whose approved order is still unconfirmed"
      >
        <BellRing className="h-3.5 w-3.5" />
        Remind unconfirmed
      </button>

      <DraggableModal
        open={open}
        onClose={close}
        widthClass="max-w-lg w-full mx-4"
        title="Remind unconfirmed orders"
      >
        <div className="space-y-3 p-1 text-sm">
          {phase === 'loading' && <p className="py-6 text-center text-muted">Reading the season…</p>}

          {phase !== 'loading' && error && (
            <p className="rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-danger-fg">{error}</p>
          )}

          {phase === 'ready' && !error && plan && (
            <>
              {toSend === 0 ? (
                <p className="text-muted">
                  {plan.total_members === 0
                    ? 'Every approved order has been confirmed — there is nobody to remind.'
                    : `All ${plan.total_members} member${plan.total_members === 1 ? '' : 's'} on this list were already reminded today. Each member is reminded once a day, so the list starts fresh tomorrow.`}
                </p>
              ) : (
                <>
                  <p className="text-fg">
                    <strong>{toSend}</strong> member{toSend === 1 ? '' : 's'} hold{' '}
                    <strong>{toSendOrders}</strong> approved order{toSendOrders === 1 ? '' : 's'} they never
                    confirmed, worth <strong>{naira(toSendAmount)}</strong>.
                  </p>
                  <p className="text-muted">
                    Each one gets a bell notification and an email listing their orders, with the link to confirm.
                    Sending one every {Math.round(Number(plan.interval_ms || 4000) / 1000)} seconds keeps the coop
                    mailbox inside its hourly limit — leave this open until it finishes.
                  </p>
                  {skipped > 0 && (
                    <p className="text-muted">
                      {skipped} already reminded today and will be skipped.
                    </p>
                  )}
                  {plan.missing_email > 0 && (
                    <p className="text-muted">
                      {plan.missing_email} have no email address: they get the bell notification only.
                    </p>
                  )}
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={close}
                      className="rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-fg hover:bg-subtle"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={run}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-sm font-medium text-on-accent hover:bg-brand-hover"
                    >
                      <Mail className="h-3.5 w-3.5" />
                      Send {toSend} reminder{toSend === 1 ? '' : 's'}
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {(phase === 'running' || phase === 'done') && (
            <>
              <div className="flex items-baseline justify-between">
                <span className="font-medium text-fg">
                  {phase === 'running' ? 'Reminding…' : 'Finished'}
                </span>
                <span className="tabular-nums text-muted">
                  {progress.done} of {progress.total}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-subtle">
                <div className="h-full rounded-full bg-brand transition-[width] duration-300" style={{ width: `${percent}%` }} />
              </div>
              <p className="text-muted">
                {progress.sent} sent{progress.failed ? ` · ${progress.failed} failed` : ''}
                {skipped ? ` · ${skipped} were already reminded today` : ''}
              </p>
              {failures.length > 0 && (
                <div className="max-h-40 overflow-y-auto rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger-fg">
                  {failures.map((f) => (
                    <div key={f}>{f}</div>
                  ))}
                </div>
              )}
              {phase === 'done' && (
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={close}
                    className="rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-fg hover:bg-subtle"
                  >
                    Close
                  </button>
                </div>
              )}
              {phase === 'running' && (
                <p className="text-xs text-muted">
                  Closing this stops the run. Members already sent keep their reminder.
                </p>
              )}
            </>
          )}
        </div>
      </DraggableModal>
    </>
  )
}
