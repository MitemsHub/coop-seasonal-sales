'use client'

// app/components/ExhibitionChat.jsx
// One chat surface, used by both ends of the conversation: the stand's Messages
// page and the member's Messages page. The only difference is which side of
// each message is "mine" and which id identifies the other party, so the
// layout, polling and read receipts live here once.
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, MessageSquare, Send } from 'lucide-react'
import Button from './ui/Button'
import Skeleton from './ui/Skeleton'
import Badge from './ui/Badge'

const THREAD_POLL_MS = 20_000
const OPEN_POLL_MS = 8_000

const timeOf = (iso) => {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    const today = new Date()
    const sameDay = d.toDateString() === today.toDateString()
    return sameDay
      ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export default function ExhibitionChat({ role, apiBase, emptyHint, openWith = null }) {
  const isVendor = role === 'vendor'
  const otherParam = isVendor ? 'member_id' : 'vendor_id'
  const otherField = isVendor ? 'member_id' : 'vendor_id'
  const mySender = isVendor ? 'vendor' : 'member'

  const [threads, setThreads] = useState([])
  const [activeId, setActiveId] = useState(null)
  const [activeLabel, setActiveLabel] = useState('')
  const [messages, setMessages] = useState([])
  const [loadingThreads, setLoadingThreads] = useState(true)
  const [loadingThread, setLoadingThread] = useState(false)
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)
  const [err, setErr] = useState('')
  const activeRef = useRef(null)
  const bottomRef = useRef(null)
  const autoOpenedRef = useRef(false)

  const labelOf = (t) =>
    isVendor ? t.member_name || t.member_id : t.vendor_name || `Stand #${t.vendor_id}`

  const loadThreads = useCallback(async () => {
    try {
      const res = await fetch(apiBase, { cache: 'no-store' })
      const json = await res.json().catch(() => null)
      if (json?.ok) setThreads(json.threads || [])
    } catch {
      // The list refreshes on the next poll; a failed one must not blank it.
    } finally {
      setLoadingThreads(false)
    }
  }, [apiBase])

  const loadThread = useCallback(
    async (id) => {
      if (!id) return
      try {
        const res = await fetch(`${apiBase}?${otherParam}=${encodeURIComponent(id)}`, { cache: 'no-store' })
        const json = await res.json().catch(() => null)
        if (json?.ok) {
          setMessages(json.messages || [])
          if (json.vendor?.name) setActiveLabel(json.vendor.name)
        }
      } catch {
        // Keep whatever is on screen.
      }
    },
    [apiBase, otherParam]
  )

  useEffect(() => { loadThreads() }, [loadThreads])

  const open = async (thread) => {
    const id = thread[otherField]
    activeRef.current = id
    setActiveId(id)
    setActiveLabel(labelOf(thread))
    setLoadingThread(true)
    setErr('')
    await loadThread(id)
    setLoadingThread(false)
    // Opening a thread is reading it.
    fetch(apiBase, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [otherParam]: id }),
    }).catch(() => null)
    setThreads((prev) => prev.map((t) => (t[otherField] === id ? { ...t, unread: 0 } : t)))
  }

  // Keep the open conversation and the list fresh while the tab is visible.
  useEffect(() => {
    let timer
    const tick = () => {
      if (document.visibilityState !== 'visible') return
      loadThreads()
      if (activeRef.current) loadThread(activeRef.current)
    }
    const schedule = () => {
      timer = setTimeout(() => {
        tick()
        schedule()
      }, activeRef.current ? OPEN_POLL_MS : THREAD_POLL_MS)
    }
    schedule()
    const onVisible = () => { if (document.visibilityState === 'visible') tick() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [loadThreads, loadThread])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [messages.length, activeId])

  const send = async (e) => {
    e.preventDefault()
    const text = body.trim()
    if (!text || !activeId) return
    setSending(true)
    setErr('')
    try {
      const res = await fetch(apiBase, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [otherParam]: activeId, body: text }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Could not send that message.')
      setBody('')
      await loadThread(activeId)
      loadThreads()
    } catch (e2) {
      setErr(e2.message || 'Could not send that message.')
    } finally {
      setSending(false)
    }
  }

  // Reaching the page from an order ("Message vendor") opens that stand's
  // thread straight away — a member with no history yet has no thread row to
  // click, and the first message is the one that starts it.
  useEffect(() => {
    if (!openWith || autoOpenedRef.current) return
    const id = Number(openWith)
    if (!Number.isFinite(id) || id <= 0) return
    autoOpenedRef.current = true
    const existing = threads.find((t) => Number(t[otherField]) === id)
    if (existing) {
      open(existing)
    } else {
      activeRef.current = id
      setActiveId(id)
      setActiveLabel(isVendor ? `Member ${id}` : `Stand #${id}`)
      loadThread(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openWith, threads.length])

  const activeThread = threads.find((t) => t[otherField] === activeId)

  return (
    <div className="grid gap-3 lg:grid-cols-[280px_1fr]">
      <aside className={`rounded-2xl border border-line bg-surface ${activeId ? 'hidden lg:block' : ''}`}>
        <div className="border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold text-fg">Conversations</h2>
        </div>
        {loadingThreads ? (
          <div className="space-y-2 p-3">
            {[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 rounded-xl" />)}
          </div>
        ) : threads.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
            <MessageSquare className="h-7 w-7 text-muted/60" strokeWidth={1.5} />
            <p className="text-sm font-medium text-fg">No messages yet</p>
            <p className="text-xs text-muted">{emptyHint}</p>
          </div>
        ) : (
          <ul className="max-h-[60vh] divide-y divide-line-subtle overflow-y-auto">
            {threads.map((t) => {
              const id = t[otherField]
              const active = id === activeId
              return (
                <li key={id}>
                  <button
                    type="button"
                    onClick={() => open(t)}
                    className={`flex w-full flex-col gap-0.5 px-4 py-3 text-left transition-colors ${
                      active ? 'bg-brand-subtle/50' : 'hover:bg-subtle'
                    }`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-fg">{labelOf(t)}</span>
                      {t.unread > 0 ? <Badge tone="brand">{t.unread}</Badge> : null}
                    </span>
                    <span className="truncate text-xs text-muted">
                      {t.last_sender === mySender ? 'You: ' : ''}
                      {t.last_body}
                    </span>
                    <span className="text-[11px] text-subtext">{timeOf(t.last_at)}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </aside>

      <section className={`flex min-h-[60vh] flex-col rounded-2xl border border-line bg-surface ${activeId ? '' : 'hidden lg:flex'}`}>
        {!activeId ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <MessageSquare className="h-8 w-8 text-muted/60" strokeWidth={1.5} />
            <p className="text-sm font-medium text-fg">Pick a conversation</p>
            <p className="text-xs text-muted">{emptyHint}</p>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
              <button
                type="button"
                onClick={() => { setActiveId(null); activeRef.current = null }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-fg lg:hidden"
                aria-label="Back to conversations"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-fg">{activeLabel}</p>
                {isVendor && activeThread?.member_phone ? (
                  <p className="truncate text-xs text-muted">{activeThread.member_phone}</p>
                ) : null}
                {!isVendor && activeThread?.vendor_branch ? (
                  <p className="truncate text-xs text-muted">{activeThread.vendor_branch}</p>
                ) : null}
              </div>
            </div>

            <div className="flex-1 space-y-2 overflow-y-auto px-3 py-3" style={{ maxHeight: '55vh' }}>
              {loadingThread ? (
                <div className="space-y-2">
                  {[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 rounded-xl" />)}
                </div>
              ) : messages.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted">
                  Say hello — this is the first message in this conversation.
                </p>
              ) : (
                messages.map((m) => {
                  const mine = m.sender_role === mySender
                  return (
                    <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
                      <div
                        className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${
                          mine
                            ? 'bg-brand text-brand-fg'
                            : 'border border-line bg-subtle text-fg'
                        }`}
                      >
                        <p className="whitespace-pre-line break-words">{m.body}</p>
                        <p className={`mt-1 text-[10px] ${mine ? 'text-brand-fg/70' : 'text-subtext'}`}>
                          {timeOf(m.created_at)}
                        </p>
                      </div>
                    </div>
                  )
                })
              )}
              <div ref={bottomRef} />
            </div>

            {err ? <p className="px-3 pb-1 text-xs text-danger-fg">{err}</p> : null}

            <form onSubmit={send} className="flex items-end gap-2 border-t border-line p-2.5">
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={1}
                maxLength={2000}
                placeholder="Enter your message"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    send(e)
                  }
                }}
                className="max-h-32 min-h-[40px] flex-1 resize-y rounded-xl border border-line bg-surface px-3 py-2 text-sm text-fg placeholder:text-muted focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30"
              />
              <Button type="submit" leftIcon={Send} loading={sending} disabled={!body.trim()}>
                Send
              </Button>
            </form>
          </>
        )}
      </section>
    </div>
  )
}
