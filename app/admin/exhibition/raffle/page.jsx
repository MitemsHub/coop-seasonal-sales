'use client'

// app/admin/exhibition/raffle/page.jsx
// Raffle desk for the exhibition. Set the amount that qualifies, see which
// members earned a ticket, then spin the wheel to draw the winner.
//
// The draw is decided in code, not by where the pointer looks: a random
// index is picked first and the wheel is spun to land on it. Every ticket
// holder is on the wheel — no finalist draw, no redraw — and each winner is
// taken off it, so one member cannot win twice in a season.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Mail, RefreshCw, Search, Ticket, Trophy } from 'lucide-react'
import ProtectedRoute from '../../../components/ProtectedRoute'
import Badge from '../../../components/ui/Badge'
import Button from '../../../components/ui/Button'
import Card from '../../../components/ui/Card'
import Input from '../../../components/ui/Input'
import Select from '../../../components/ui/Select'
import Skeleton from '../../../components/ui/Skeleton'
import { Table, THead, TBody, TR, TH, TD } from '../../../components/ui/Table'
import Pagination from '../../../components/ui/Pagination'

const naira = (v) =>
  new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency: 'NGN',
    maximumFractionDigits: 0,
  }).format(Number(v || 0))

const stamp = (iso) => {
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

const SLICE_COLORS = ['#0d9488', '#f59e0b', '#3b82f6', '#8b5cf6', '#ef4444', '#22c55e', '#0ea5e9', '#db2777']
// Past this many slices a slice is thinner than the smallest label, so the
// wheel is drawn as slices alone and each slice carries its name as a tooltip.
// Every ticket holder is still on it.
const MAX_LABELLED_SLICES = 36
const SPIN_MS = 4800
// The desk's location survives a reload: same branch, same draw list.
const RAFFLE_BRANCH_KEY = 'exhibitionRaffleBranch'

// A prize draw should not depend on Math.random's seed. Draw indexes from the
// platform CSPRNG with rejection sampling, so every slice — and every finalist
// taken from a pool larger than the wheel — is exactly equally likely.
function randomIndex(max) {
  if (max <= 1) return 0
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (!cryptoObj?.getRandomValues) return Math.floor(Math.random() * max)
  const limit = Math.floor(0x100000000 / max) * max
  const buf = new Uint32Array(1)
  let value = 0
  do {
    cryptoObj.getRandomValues(buf)
    value = buf[0]
  } while (value >= limit)
  return value % max
}

function shuffle(list) {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

// One prize per member: a winner is out of the running for the rest of the
// season. Ids are normalised exactly as the tickets are, so case or stray
// spaces in either table cannot slip a past winner back onto the wheel.
function winnerIds(draws, ...extraIds) {
  const seen = new Set()
  for (const d of draws || []) {
    const id = String(d?.winner_member_id ?? '').trim().toUpperCase()
    if (id) seen.add(id)
  }
  for (const raw of extraIds) {
    const id = String(raw ?? '').trim().toUpperCase()
    if (id) seen.add(id)
  }
  return seen
}

function excludingWinners(list, draws, ...extraIds) {
  const won = winnerIds(draws, ...extraIds)
  if (!won.size) return list
  return list.filter((e) => !won.has(String(e?.member_id ?? '').trim().toUpperCase()))
}

// A draw exists only once the server holds the row. The POST is retried because
// a winner already announced to a hall cannot be reconstructed afterwards, and
// a 4xx is a refusal rather than a blip, so it is returned immediately.
async function postDraw(payload) {
  let lastError = ''
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch('/api/admin/exhibition/raffle/draws', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => null)
      if (res.ok && json?.ok) return { ok: true, draw: json.draw }
      if (json?.already_won) return { ok: false, alreadyWon: true, error: json.error }
      if (res.status < 500) return { ok: false, error: json?.error || 'This draw was not recorded.' }
      lastError = json?.error || `the server answered ${res.status}`
    } catch (e) {
      lastError = e?.message || 'network error'
    }
    await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)))
  }
  return { ok: false, error: `This draw was not recorded: ${lastError}` }
}

// The settled wheel is kept in the tab until the server confirms it. A reload,
// a dropped connection or a closed lid then costs a retry instead of the draw.
const PENDING_KEY = 'raffle:pending-draw'

function savePendingDraw(draw) {
  try {
    if (draw) window.sessionStorage.setItem(PENDING_KEY, JSON.stringify(draw))
    else window.sessionStorage.removeItem(PENDING_KEY)
  } catch {
    // Private mode or a full quota: the in-memory copy still works.
  }
}

function readPendingDraw() {
  try {
    const raw = window.sessionStorage.getItem(PENDING_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function lastName(member) {
  const name = String(member?.member_name || '').trim()
  if (!name) return member?.member_id || '—'
  const parts = name.split(/\s+/)
  return parts.length > 2 ? parts.slice(-2).join(' ') : name
}

function SpinWheel({ pool, rotation, spinning }) {
  const n = pool.length
  const seg = n ? 360 / n : 360
  // Names run along the radius, not along the arc: at 15+ slices a tangential
  // label is wider than the slice itself and every name piles up on its
  // neighbours. Beyond the labelled limit the names would be unreadable noise
  // over every slice, so only the slices are drawn.
  const showLabels = n <= MAX_LABELLED_SLICES
  // Names run along the radius, not along the arc: at 15+ slices a tangential
  // label is wider than the slice itself and every name piles up on its
  // neighbours, which is why only a handful used to be readable.
  const fontSize = Math.max(6, Math.min(11, 165 / Math.max(n, 1)))
  const maxChars = n > 24 ? 10 : n > 16 ? 13 : 16

  const arc = (i) => {
    const a0 = ((i * seg - 90) * Math.PI) / 180
    const a1 = (((i + 1) * seg - 90) * Math.PI) / 180
    const large = seg > 180 ? 1 : 0
    const x0 = 160 + 150 * Math.cos(a0)
    const y0 = 160 + 150 * Math.sin(a0)
    const x1 = 160 + 150 * Math.cos(a1)
    const y1 = 160 + 150 * Math.sin(a1)
    return `M160,160 L${x0},${y0} A150,150 0 ${large} 1 ${x1},${y1} Z`
  }

  return (
    <div className="relative mx-auto w-full max-w-[360px]">
      <svg viewBox="0 0 320 320" className="h-auto w-full" role="img" aria-label="Raffle wheel">
        <g
          style={{
            transform: `rotate(${rotation}deg)`,
            transformOrigin: '160px 160px',
            transition: spinning ? `transform ${SPIN_MS}ms cubic-bezier(0.15, 0.65, 0.14, 1)` : 'none',
          }}
        >
          {n === 0 ? (
            <circle cx="160" cy="160" r="150" fill="#e5e7eb" />
          ) : n === 1 ? (
            <>
              <circle cx="160" cy="160" r="150" fill={SLICE_COLORS[0]} />
              <g transform="rotate(0 160 160)">
                <text
                  x="242"
                  y={164}
                  textAnchor="middle"
                  fill="#fff"
                  fontSize={fontSize}
                  fontWeight="600"
                >
                  {lastName(pool[0]).slice(0, 16)}
                </text>
              </g>
            </>
          ) : (
            pool.map((entry, i) => {
              // Slices start at 12 o'clock (-90°), so the label has to carry the
              // same offset or the name lands in the neighbouring wedge and is
              // painted over by it.
              const mid = ((i + 0.5) * seg - 90 + 360) % 360
              // Left half: flip the text 180° so it still reads left-to-right
              // instead of upside down, and keep it ending at the rim.
              const flipped = mid > 90 && mid < 270
              return (
                <g key={`${entry.member_id}-${i}`}>
                  <path
                    d={arc(i)}
                    fill={SLICE_COLORS[i % SLICE_COLORS.length]}
                    stroke="#fff"
                    // A hairline per edge: at 300 slices a 0.6px divider is a
                    // fifth of the slice and washes the whole wheel out.
                    strokeWidth={n > 120 ? 0.15 : 0.6}
                  >
                    <title>{`${entry.member_name || entry.member_id} · ${entry.member_id}`}</title>
                  </path>
                  {showLabels && (
                  <g transform={`rotate(${mid} 160 160)`}>
                    <text
                      x={304}
                      y={160}
                      textAnchor={flipped ? 'start' : 'end'}
                      dominantBaseline="middle"
                      transform={flipped ? 'rotate(180 304 160)' : undefined}
                      fill="#fff"
                      fontSize={fontSize}
                      fontWeight="600"
                    >
                      {lastName(entry).slice(0, maxChars)}
                    </text>
                  </g>
                  )}
                </g>
              )
            })
          )}
          <circle cx="160" cy="160" r="24" fill="#fff" stroke="#d1d5db" strokeWidth="2" />
        </g>
        <polygon points="160,2 148,24 172,24" fill="#ef4444" />
      </svg>
    </div>
  )
}

export default function ExhibitionRafflePage() {
  const [cycles, setCycles] = useState([])
  const [cycleId, setCycleId] = useState('')
  // The location the draw is for. Entries come from orders placed at that
  // branch, so a Lagos desk never sees an Abuja ticket on its wheel.
  const [branches, setBranches] = useState([])
  // A desk draws the same location all day, so the pick is remembered between
  // visits instead of being reselected every morning.
  const [branchId, setBranchId] = useState(() => {
    try {
      return localStorage.getItem(RAFFLE_BRANCH_KEY) || ''
    } catch {
      return ''
    }
  })
  const [minAmount, setMinAmount] = useState('1000000')
  const [entries, setEntries] = useState([])
  const [totals, setTotals] = useState({ members: 0, orders: 0, amount: 0, shopping_members: 0 })
  const [cycle, setCycle] = useState(null)
  const [loading, setLoading] = useState(true)
  const [msg, setMsg] = useState(null)

  const [pool, setPool] = useState([])
  const [rotation, setRotation] = useState(0)
  const [spinning, setSpinning] = useState(false)
  const [winner, setWinner] = useState(null)
  // True once the wheel on screen has produced a winner. Its finalists stay put
  // so the result can be read beside the slice that won, but the next spin must
  // draw a fresh set — otherwise the members left off this wheel could never
  // win again, and a second draw would be rigged against 90% of the tickets.
  const [wheelUsed, setWheelUsed] = useState(false)
  // Audit trail: every completed spin is stored server-side, and the page
  // reloads this season's past draws alongside the entries.
  const [draws, setDraws] = useState([])
  // Which location's draws the desk is reading. '' is everything, 'season' is
  // the draws that belong to no location (the season-wide view).
  const [drawLocation, setDrawLocation] = useState('')
  // The locations the recorded draws name, taken from the draws themselves so a
  // row stays reachable after its branch is renamed or closed.
  const drawLocations = useMemo(() => {
    const named = new Map()
    for (const d of draws) {
      const id = Number(d.branch_id || 0)
      if (id > 0 && !named.has(id)) named.set(id, d.branch_name || `Branch #${id}`)
    }
    return [...named]
      .map(([id, name]) => ({ value: String(id), name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [draws])

  const visibleDraws = useMemo(() => {
    if (!drawLocation) return draws
    if (drawLocation === 'season') return draws.filter((d) => !Number(d.branch_id || 0))
    return draws.filter((d) => String(d.branch_id || '') === drawLocation)
  }, [draws, drawLocation])
  // A settled draw that the server has not accepted yet, and whether a retry is
  // in flight. While one is held the wheel is locked: spinning again would throw
  // away a winner the hall has already seen.
  const [unsavedDraw, setUnsavedDraw] = useState(null)
  const [saving, setSaving] = useState(false)
  // Emailing the winner: whose mail is in flight, and what the desk was told.
  const [mailing, setMailing] = useState('')
  const [mailNote, setMailNote] = useState(null)
  const [drawNote, setDrawNote] = useState('')
  // The qualifying amount the entries on screen were actually loaded with. The
  // input box can be edited afterwards, so a draw must record this figure (not
  // the box) or its amount would disagree with the finalists it lists.
  const [loadedMin, setLoadedMin] = useState(0)
  // The same applies to the location: a draw belongs to the branch its entries
  // came from, which a desk may have changed in the picker since.
  const [loadedBranch, setLoadedBranch] = useState(0)
  // A remembered location that the season no longer has falls back to all
  // locations once, rather than filtering every request to nothing.
  const branchResetRef = useRef(false)
  // The holder list is the longest thing on this page. Read a page at a time it
  // ends level with the wheel instead of running on for every ticket in the hat.
  const [ticketPage, setTicketPage] = useState(1)
  const [ticketPageSize, setTicketPageSize] = useState(10)
  // A search is a view of the holder list, never a filter on who can win: the
  // wheel is drawn from every ticket even while a name is being looked up.
  const [search, setSearch] = useState('')
  const timer = useRef(null)

  const load = useCallback(async (opts = {}) => {
    const nextCycle = opts.cycleId ?? cycleId
    const nextBranch = opts.branchId ?? branchId
    const nextMin = opts.minAmount ?? minAmount
    setLoading(true)
    setMsg(null)
    try {
      const qs = new URLSearchParams()
      if (nextCycle) qs.set('cycle_id', String(nextCycle))
      if (nextBranch) qs.set('branch_id', String(nextBranch))
      if (String(nextMin).trim() !== '') qs.set('min_amount', String(nextMin))
      const res = await fetch(`/api/admin/exhibition/raffle?${qs}`, { cache: 'no-store' })
      const ct = res.headers.get('content-type') || ''
      if (!ct.includes('application/json')) throw new Error(`Unexpected response (${res.status})`)
      const json = await res.json()
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Failed to load raffle entries')

      setCycles(json.cycles || [])
      setBranches(json.branches || [])
      if (
        nextBranch &&
        Array.isArray(json.branches) &&
        json.branches.length &&
        !json.branches.some((b) => String(b.id) === String(nextBranch))
      ) {
        try {
          localStorage.removeItem(RAFFLE_BRANCH_KEY)
        } catch {}
        if (!branchResetRef.current) {
          branchResetRef.current = true
          setBranchId('')
          return load({ ...opts, branchId: '' })
        }
      }
      setCycle(json.cycle || null)
      if (!nextCycle && json.cycle?.id) setCycleId(String(json.cycle.id))
      setEntries(json.entries || [])
      // A new season or qualifying amount is a new list; stay on its first page.
      setTicketPage(1)
      setSearch('')
      setTotals(json.totals || { members: 0, orders: 0, amount: 0, shopping_members: 0 })
      setLoadedMin(Number(json.min_amount ?? nextMin ?? 0) || 0)
      setLoadedBranch(Number(json.branch?.id || 0) || 0)
      // Past draws are scoped to the season the entries came from, and read
      // before the wheel is built: a member who has already won is out of the
      // running, so the wheel must not put them back in it.
      const drawQs = new URLSearchParams({ limit: '100' })
      if (json.cycle?.id) drawQs.set('cycle_id', String(json.cycle.id))
      let drawJson = null
      try {
        const drawRes = await fetch(`/api/admin/exhibition/raffle/draws?${drawQs}`, { cache: 'no-store' })
        drawJson = await drawRes.json().catch(() => null)
      } catch {
        drawJson = null
      }
      if (drawJson?.ok) {
        setDraws(drawJson.draws || [])
        setDrawNote(
          drawJson.migration_required
            ? `Draws are not being saved yet — run ${drawJson.migration_file || 'the raffle-draws migration'}, then reload.`
            : ''
        )
      } else {
        // Nobody can be ruled out if the winners could not be read, so say so
        // rather than quietly letting a past winner back onto the wheel.
        setDrawNote('Past winners could not be checked — the wheel may include someone who has already won.')
      }
      // A draw that never reached the server is still held in this tab.
      const pending = readPendingDraw()
      const heldDraw = pending && Number(pending.cycle_id) === Number(json.cycle?.id) ? pending : null
      setUnsavedDraw(heldDraw)
      if (heldDraw) {
        setDrawNote('A draw from this tab was never saved. Record it below so it appears in the list.')
        // A winner the hall has already seen must not depend on someone
        // noticing this panel: try the save again as soon as the page loads,
        // with the season and finalists the draw was spun with. A reload used
        // to leave the row unsaved until the desk clicked, and every reload
        // before that lost the draw for good.
        const recovered = await postDraw({
          cycle_id: heldDraw.cycle_id,
          min_amount: heldDraw.min_amount,
          branch_id: heldDraw.branch_id || null,
          finalists: heldDraw.finalists,
          winner_member_id: heldDraw.winner_member_id,
        })
        if (recovered.ok) {
          savePendingDraw(null)
          setUnsavedDraw(null)
          setDraws((prev) => [recovered.draw, ...prev])
          setDrawNote('The unsaved draw from this tab has now been recorded.')
        } else if (recovered.alreadyWon) {
          savePendingDraw(null)
          setUnsavedDraw(null)
          setDrawNote('That draw was already recorded.')
        } else {
          setDrawNote(`A draw from this tab is still not saved: ${recovered.error}`)
        }
      }
      setPool(
        shuffle(
          excludingWinners(
            json.entries || [],
            drawJson?.ok ? drawJson.draws : [],
            heldDraw?.winner_member_id
          )
        )
      )
      setWheelUsed(false)
      setWinner(null)
    } catch (e) {
      setMsg({ type: 'error', text: e?.message || 'Failed to load raffle entries' })
    } finally {
      setLoading(false)
    }
  }, [cycleId, minAmount, branchId])

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])

  const recordDraw = useCallback(
    async (winnerEntry, finalists) => {
      if (!cycle?.id || !winnerEntry) return
      const payload = {
        cycle_id: cycle.id,
        min_amount: loadedMin,
        branch_id: loadedBranch || null,
        finalists: finalists || pool,
        winner_member_id: winnerEntry.member_id,
      }
      const held = { ...payload, winner: winnerEntry, spun_at: new Date().toISOString() }
      savePendingDraw(held)
      setSaving(true)
      setUnsavedDraw(null)
      const result = await postDraw(payload)
      setSaving(false)
      if (!result.ok) {
        setUnsavedDraw(held)
        setDrawNote(result.error)
        return
      }
      savePendingDraw(null)
      setDrawNote('')
      setDraws((prev) => [result.draw, ...prev])
    },
    [cycle?.id, loadedMin, loadedBranch, pool]
  )

  // Write a held draw again, using the season and amount it was spun with
  // rather than whatever the page is set to now.
  const retryUnsavedDraw = useCallback(async () => {
    if (!unsavedDraw) return
    setSaving(true)
    const result = await postDraw({
      cycle_id: unsavedDraw.cycle_id,
      min_amount: unsavedDraw.min_amount,
      branch_id: unsavedDraw.branch_id || null,
      finalists: unsavedDraw.finalists,
      winner_member_id: unsavedDraw.winner_member_id,
    })
    setSaving(false)
    if (result.alreadyWon) {
      savePendingDraw(null)
      setUnsavedDraw(null)
      setDrawNote('That draw was already saved — reloading the list.')
      load()
      return
    }
    if (!result.ok) {
      setDrawNote(result.error)
      return
    }
    savePendingDraw(null)
    setUnsavedDraw(null)
    setDrawNote('')
    setDraws((prev) => [result.draw, ...prev])
  }, [unsavedDraw, load])

  const discardUnsavedDraw = useCallback(() => {
    savePendingDraw(null)
    setUnsavedDraw(null)
    setDrawNote('')
  }, [])

  // Email the winner on screen, or one from a recorded draw. The address never
  // passes through the page: the server reads it from the member's record and
  // reports it back masked, so a mistake is visible without exposing it.
  const emailWinner = useCallback(
    async (entry) => {
      if (!cycle?.id || !entry?.member_id) return
      setMailing(entry.member_id)
      setMailNote(null)
      try {
        const res = await fetch('/api/admin/exhibition/raffle/notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cycle_id: cycle.id,
            member_id: entry.member_id,
            amount: Number(entry.amount) || 0,
            orders: Number(entry.orders) || 0,
          }),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok || !json?.ok) throw new Error(json?.error || 'The email was not sent.')
        setMailNote({ type: 'ok', memberId: entry.member_id, text: `Winner email sent to ${json.sent_to}.` })
      } catch (e) {
        setMailNote({ type: 'error', memberId: entry.member_id, text: e?.message || 'The email was not sent.' })
      } finally {
        setMailing('')
      }
    },
    [cycle?.id]
  )

  const spin = () => {
    if (spinning || unsavedDraw) return
    // A wheel that has already produced a winner is refreshed here, at the
    // start of the next spin, rather than the moment the draw was recorded:
    // the winner stays next to the slice that won it until the desk turns the
    // wheel again. Everyone in `entries` is back on the new set, so no member
    // can be shut out by a wheel they were not drawn onto.
    // The winner just shown is excluded even if the record of that draw has not
    // come back yet, so a member can never be handed a second prize by a wheel
    // that was built before the audit row landed.
    const next = wheelUsed
      ? shuffle(excludingWinners(entries, draws, winner?.member_id, unsavedDraw?.winner_member_id))
      : pool
    if (!next.length) return
    if (wheelUsed) {
      setPool(next)
      setWheelUsed(false)
    }
    const index = randomIndex(next.length)
    const seg = 360 / next.length
    const target = (360 - (index + 0.5) * seg) % 360
    const current = ((rotation % 360) + 360) % 360
    const delta = (target - current + 360) % 360
    setSpinning(true)
    setWinner(null)
    setRotation(rotation + 360 * 6 + delta)
    timer.current = setTimeout(() => {
      setSpinning(false)
      setWinner(next[index])
      // This wheel has now had its draw; the next spin will refresh it.
      setWheelUsed(true)
      // Record only once the wheel has settled, so the audit row can never
      // claim a winner the desk did not see. The finalists are passed with the
      // winner because `pool` is about to be replaced by the fresh set.
      recordDraw(next[index], next)
    }, SPIN_MS + 150)
  }

  const qualifyingLabel = cycle?.name || cycle?.code || 'this season'
  const branchName = branches.find((b) => String(b.id) === String(branchId))?.name || ''
  // Who is still in the running. `entries` stays whole so the desk can see and
  // email a past winner; only the wheel is drawn from those who have not won.
  const wonById = winnerIds(draws, unsavedDraw?.winner_member_id)
  const eligibleEntries = entries.filter(
    (e) => !wonById.has(String(e.member_id ?? '').trim().toUpperCase())
  )
  // The search narrows what the desk is looking at, not who is in the hat: the
  // wheel and the draw always use the full `entries` list.
  const needle = search.trim().toLowerCase()
  const matchingEntries = needle
    ? entries.filter((e) =>
        [e.member_name, e.member_id, e.phone, e.branch_name, e.branch_code].some((v) =>
          String(v || '').toLowerCase().includes(needle)
        )
      )
    : entries
  // Rank is the member's place in the whole list, not in the page or in the
  // search results, so a member found by search still shows their real standing.
  const rankById = new Map(entries.map((e, i) => [e.member_id, i + 1]))
  const ticketPageCount = Math.max(1, Math.ceil(matchingEntries.length / ticketPageSize))
  const ticketPageSafe = Math.min(Math.max(1, ticketPage), ticketPageCount)
  const ticketOffset = (ticketPageSafe - 1) * ticketPageSize
  const pagedEntries = matchingEntries.slice(ticketOffset, ticketOffset + ticketPageSize)

  return (
    <ProtectedRoute allowedRoles={['admin']}>
      <div className="p-4 sm:p-6 lg:p-8">
        <div className="mb-5">
          <h1 className="text-h2 font-bold tracking-tight text-fg">Raffle Ticket</h1>
          <p className="mt-0.5 text-sm text-muted">
            A member earns a ticket once they confirm an order and their confirmed spend reaches
            the qualifying amount in {qualifyingLabel}. Spin the wheel to draw the winner.
          </p>
        </div>

        {msg && (
          <div className="mb-4 rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-fg">
            {msg.text}
          </div>
        )}

        {/* Controls */}
        <Card className="mb-5 p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
            <div className="min-w-0 flex-1">
              <label className="mb-1 block text-xs font-medium text-subtext" htmlFor="raffle-cycle">
                Season
              </label>
              <Select
                id="raffle-cycle"
                value={cycleId}
                onChange={(e) => {
                  const next = e.target.value
                  setCycleId(next)
                  load({ cycleId: next })
                }}
                className="w-full"
              >
                {cycles.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name || c.code || `Season #${c.id}`}
                    {c.status === 'active' ? ' (Active)' : ''}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-subtext" htmlFor="raffle-branch">
                Location
              </label>
              <Select
                id="raffle-branch"
                value={branchId}
                onChange={(e) => {
                  const next = e.target.value
                  setBranchId(next)
                  try {
                    if (next) localStorage.setItem(RAFFLE_BRANCH_KEY, next)
                    else localStorage.removeItem(RAFFLE_BRANCH_KEY)
                  } catch {}
                  load({ branchId: next })
                }}
                className="w-full sm:w-56"
              >
                <option value="">All locations</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name || b.code} ({b.code})
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-subtext" htmlFor="raffle-min">
                Qualifying amount
              </label>
              <Input
                id="raffle-min"
                type="number"
                min="0"
                step="50000"
                value={minAmount}
                onChange={(e) => setMinAmount(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') load()
                }}
                className="sm:w-48"
              />
            </div>
            <Button leftIcon={RefreshCw} onClick={() => load()} loading={loading}>
              Load entries
            </Button>
          </div>
          <p className="text-xs text-muted">
            {branchId && branchName
              ? `Only orders placed at ${branchName} are eligible here — switch to All locations to see the whole season. `
              : 'Every location in the season is included — pick a location to draw for one branch at a time. '}
            Qualifying spend is the value of the goods on the member's confirmed orders this
            season — loan interest is not counted, so a loan and a savings basket of the same
            goods qualify alike. Pending, approved and cancelled orders do not count.
          </p>
        </Card>

        {loading ? (
          <div className="space-y-3">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : (
          <div className="space-y-5">
            {/* Headline numbers */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-line bg-surface px-4 py-3">
                <div className="text-xs font-medium uppercase tracking-wide text-muted">
                  Qualifying members
                </div>
                <div className="mt-1 text-lg font-bold tabular-nums text-fg">{totals.members}</div>
                <div className="mt-0.5 text-xs text-muted">
                  of {totals.shopping_members || 0} with confirmed orders
                </div>
              </div>
              <div className="rounded-xl border border-line bg-surface px-4 py-3">
                <div className="text-xs font-medium uppercase tracking-wide text-muted">
                  Tickets in the hat
                </div>
                <div className="mt-1 text-lg font-bold tabular-nums text-fg">{eligibleEntries.length}</div>
                <div className="mt-0.5 text-xs text-muted">
                  {wonById.size
                    ? `One ticket per member · ${wonById.size} winner${wonById.size === 1 ? '' : 's'} out of the running`
                    : 'One ticket per qualifying member'}
                </div>
              </div>
              <div className="rounded-xl border border-line bg-surface px-4 py-3">
                <div className="text-xs font-medium uppercase tracking-wide text-muted">
                  Qualifying spend
                </div>
                <div className="mt-1 text-lg font-bold tabular-nums text-fg">{naira(totals.amount)}</div>
                <div className="mt-0.5 text-xs text-muted">{totals.orders} orders</div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
              {/* Wheel */}
              <Card className="p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-fg">The wheel</h2>
                  <Badge tone="neutral">
                    {pool.length} ticket{pool.length === 1 ? '' : 's'} on the wheel
                  </Badge>
                </div>

                {entries.length === 0 ? (
                  <p className="py-10 text-center text-sm text-muted">
                    No member reached {naira(minAmount)} in {qualifyingLabel} yet. Lower the
                    qualifying amount or pick another season.
                  </p>
                ) : eligibleEntries.length === 0 ? (
                  <p className="py-10 text-center text-sm text-muted">
                    Every qualifying member has already won this season, so there is nobody left to
                    draw. The winners are listed under Past draws.
                  </p>
                ) : (
                  <>
                    <SpinWheel pool={pool} rotation={rotation} spinning={spinning} />
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button onClick={spin} loading={spinning} leftIcon={Ticket}>
                        {spinning ? 'Spinning…' : 'Spin the wheel'}
                      </Button>
                    </div>
                    {pool.length > MAX_LABELLED_SLICES && (
                      <p className="text-center text-xs text-muted">
                        Every ticket holder has a slice. With {pool.length} on the wheel a name is
                        narrower than its slice, so hover a slice to read it — the winner is named
                        again below.
                      </p>
                    )}
                    {wonById.size > 0 && (
                      <p className="text-center text-xs text-muted">
                        {wonById.size} past winner{wonById.size === 1 ? '' : 's'} removed from the
                        wheel.
                      </p>
                    )}
                  </>
                )}

                {winner && (
                  <div className="rounded-xl border border-success-border bg-success-bg px-4 py-4 text-center">
                    <div className="mx-auto mb-1 flex h-9 w-9 items-center justify-center rounded-full bg-success-fg text-white">
                      <Trophy className="h-5 w-5" strokeWidth={2} />
                    </div>
                    <div className="text-xs font-medium uppercase tracking-wide text-success-fg">
                      Winner
                    </div>
                    <div className="mt-0.5 text-lg font-bold text-success-fg">
                      {winner.member_name || winner.member_id}
                    </div>
                    <div className="mt-0.5 text-sm text-success-fg">
                      {winner.member_id}
                      {winner.phone ? ` · ${winner.phone}` : ''}
                    </div>
                    <div className="mt-0.5 text-xs text-success-fg">
                      Shopped {naira(winner.amount)} in {winner.orders} order
                      {winner.orders === 1 ? '' : 's'}
                    </div>
                    <div className="mt-3">
                      <Button
                        variant="secondary"
                        leftIcon={Mail}
                        loading={mailing === winner.member_id}
                        onClick={() => emailWinner(winner)}
                      >
                        Email the winner
                      </Button>
                      {mailNote?.memberId === winner.member_id && (
                        <p
                          className={`mt-1.5 text-xs ${mailNote.type === 'error' ? 'text-danger-fg' : 'text-success-fg'}`}
                        >
                          {mailNote.text}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {winner && (
                  <p className="mt-2 text-center text-xs text-muted">
                    The next spin draws a fresh set from the {eligibleEntries.length} tickets still
                    in the running.
                  </p>
                )}
              </Card>

              {/* Entries */}
              <Card className="p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-sm font-semibold text-fg">Ticket holders</h2>
                  <span className="text-xs text-muted">
                    Issued on confirmation · qualifying {naira(loadedMin)} · highest spend first
                  </span>
                </div>
                {String(minAmount) !== String(loadedMin) && (
                  <p className="rounded-lg border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-fg">
                    The amount box says {naira(minAmount)} but these entries were loaded with{' '}
                    {naira(loadedMin)}. Press Load entries to apply the new amount.
                  </p>
                )}
                <div className="relative mt-3">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <Input
                    type="search"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value)
                      setTicketPage(1)
                    }}
                    placeholder="Search name, member ID, phone or branch…"
                    aria-label="Search ticket holders"
                    className="pl-9"
                  />
                </div>
                {needle && (
                  <p className="mt-1.5 text-xs text-muted">
                    {matchingEntries.length} of {entries.length} ticket holders match. The wheel is
                    still drawn from all {entries.length}.
                  </p>
                )}
                {matchingEntries.length === 0 ? (
                  <p className="text-sm text-muted">
                    {entries.length === 0
                      ? 'No qualifying members.'
                      : `No ticket holder matches "${search.trim()}".`}
                  </p>
                ) : (
                  <>
                    <Table>
                      <THead>
                        <TR>
                          <TH className="pl-0">#</TH>
                          <TH>Member</TH>
                          <TH className="text-right">Orders</TH>
                          <TH className="text-right">Spend</TH>
                        </TR>
                      </THead>
                      <TBody>
                        {pagedEntries.map((e, i) => (
                          <TR key={e.member_id}>
                            <TD className="pl-0 text-xs text-muted">
                              {rankById.get(e.member_id) ?? ticketOffset + i + 1}
                            </TD>
                            <TD>
                              <div className="flex items-center gap-2">
                                <span className="min-w-0 truncate font-medium text-fg">
                                  {e.member_name || '—'}
                                </span>
                                {wonById.has(String(e.member_id).trim().toUpperCase()) && (
                                  <Badge tone="success">Won</Badge>
                                )}
                              </div>
                              <div className="text-xs text-muted">
                                {e.member_id}
                                {e.phone ? ` · ${e.phone}` : ''}
                              </div>
                            </TD>
                            <TD className="text-right tabular-nums text-muted">{e.orders}</TD>
                            <TD className="text-right font-medium tabular-nums text-fg">
                              {naira(e.amount)}
                            </TD>
                          </TR>
                        ))}
                      </TBody>
                    </Table>
                    {matchingEntries.length > ticketPageSize && (
                      <Pagination
                        page={ticketPageSafe}
                        pageCount={ticketPageCount}
                        pageSize={ticketPageSize}
                        pageSizeOptions={[10, 25, 50]}
                        totalItems={matchingEntries.length}
                        itemLabel={needle ? 'matches' : 'ticket holders'}
                        onPageChange={setTicketPage}
                        onPageSizeChange={(next) => {
                          setTicketPageSize(next)
                          setTicketPage(1)
                        }}
                        disabled={spinning}
                        flush
                        className="mt-3 border-t border-line pt-3"
                      />
                    )}
                  </>
                )}
              </Card>
            </div>

            {/* Past draws — the audit trail */}
            <Card className="p-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-fg">Past draws</h2>
                <div className="flex flex-wrap items-center gap-2">
                  {draws.length > 0 && (
                    <Select
                      value={drawLocation}
                      onChange={(e) => setDrawLocation(e.target.value)}
                      className="w-48"
                      aria-label="Filter past draws by location"
                    >
                      <option value="">All draws</option>
                      <option value="season">Season-wide (All locations)</option>
                      {drawLocations.map((l) => (
                        <option key={l.value} value={l.value}>
                          {l.name}
                        </option>
                      ))}
                    </Select>
                  )}
                  <span className="text-xs text-muted">
                    {drawLocation && visibleDraws.length !== draws.length
                      ? `${visibleDraws.length} of ${draws.length} recorded`
                      : `${draws.length} recorded`}
                    {cycle ? ` · ${qualifyingLabel}` : ''}
                  </span>
                </div>
              </div>

              {drawNote && (
                <div className="rounded-lg border border-warning-border bg-warning-bg px-3 py-2 text-xs text-warning-fg">
                  {drawNote}
                </div>
              )}

              {unsavedDraw && (
                <div className="mt-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger-fg">
                  <p>
                    The last spin — winner{' '}
                    <strong>{unsavedDraw.winner?.member_name || unsavedDraw.winner_member_id}</strong>{' '}
                    — has not been saved, so it is missing from the list below and the wheel is
                    locked until it is.
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <Button size="sm" variant="secondary" loading={saving} onClick={retryUnsavedDraw}>
                      Record this draw
                    </Button>
                    <button
                      type="button"
                      onClick={discardUnsavedDraw}
                      disabled={saving}
                      className="text-xs underline disabled:opacity-50"
                    >
                      Discard it
                    </button>
                  </div>
                </div>
              )}

              {draws.length === 0 ? (
                <p className="text-sm text-muted">No draws recorded for this season yet.</p>
              ) : visibleDraws.length === 0 ? (
                <p className="text-sm text-muted">
                  {drawLocation === 'season'
                    ? 'Every draw this season was for a location — none were season-wide.'
                    : `No draws at ${drawLocations.find((l) => l.value === drawLocation)?.name || 'that location'} yet.`}
                </p>
              ) : (
                <Table>
                  <THead>
                    <TR>
                      <TH className="pl-0">Drawn</TH>
                      <TH>Season</TH>
                      <TH>Location</TH>
                      <TH className="text-right">Qualifying</TH>
                      <TH>Wheel</TH>
                      <TH>Winner</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {visibleDraws.map((d) => (
                      <TR key={d.id}>
                        <TD className="whitespace-nowrap pl-0 text-xs text-muted">{stamp(d.drawn_at)}</TD>
                        <TD className="text-xs text-muted">{d.cycle_name || `#${d.cycle_id}`}</TD>
                        <TD className="text-xs text-muted">{d.branch_name || 'All locations'}</TD>
                        <TD className="text-right text-xs tabular-nums text-muted">
                          {naira(d.min_amount)}
                        </TD>
                        <TD>
                          <details>
                            <summary className="cursor-pointer text-xs font-medium text-brand">
                              {d.finalist_count} finalist{Number(d.finalist_count) === 1 ? '' : 's'}
                            </summary>
                            <ul className="mt-1 space-y-0.5 text-xs text-muted">
                              {(d.finalists || []).map((f) => (
                                <li key={f.member_id}>
                                  {f.member_name || f.member_id}
                                  <span className="text-subtext">
                                    {' '}
                                    · {f.member_id} · {naira(f.amount)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        </TD>
                        <TD>
                          <div className="font-medium text-fg">{d.winner_name || d.winner_member_id}</div>
                          <div className="text-xs text-muted">
                            {d.winner_member_id} · {naira(d.winner_amount)}
                            {d.drawn_by ? ` · by ${d.drawn_by}` : ''}
                          </div>
                          <button
                            type="button"
                            disabled={mailing === d.winner_member_id}
                            onClick={() =>
                              emailWinner({
                                member_id: d.winner_member_id,
                                amount: d.winner_amount,
                                orders: d.winner_orders,
                              })
                            }
                            className="mt-1 text-xs font-medium text-brand hover:underline disabled:opacity-50"
                          >
                            {mailing === d.winner_member_id ? 'Sending…' : 'Email winner'}
                          </button>
                          {mailNote?.memberId === d.winner_member_id && (
                            <p
                              className={`mt-1 text-xs ${mailNote.type === 'error' ? 'text-danger-fg' : 'text-success-fg'}`}
                            >
                              {mailNote.text}
                            </p>
                          )}
                        </TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </Card>
          </div>
        )}
      </div>
    </ProtectedRoute>
  )
}
