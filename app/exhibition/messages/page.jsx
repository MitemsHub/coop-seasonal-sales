'use client'

// app/exhibition/messages/page.jsx
// A member's conversations with the stands they bought from. Arriving from an
// order ("Message vendor") opens that stand's thread.
import { Suspense } from 'react'
import { useSearchParams } from 'next/navigation'
import ExhibitionChat from '../../components/ExhibitionChat'
import Skeleton from '../../components/ui/Skeleton'

function MessagesInner() {
  const params = useSearchParams()
  const vendorId = Number(params.get('vendor_id') || 0)
  return (
    <ExhibitionChat
      role="member"
      apiBase="/api/exhibition/messages"
      emptyHint="Open an order and tap Message vendor to start a conversation."
      openWith={Number.isFinite(vendorId) && vendorId > 0 ? vendorId : null}
    />
  )
}

export default function MemberMessagesPage() {
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
      <header>
        <h1 className="font-display text-xl font-semibold tracking-tight text-fg sm:text-2xl">Messages</h1>
        <p className="mt-1 text-sm text-muted">
          Ask a vendor about an order — size, colour, collection — without leaving the market.
        </p>
      </header>
      <Suspense fallback={<Skeleton className="h-64 rounded-2xl" />}>
        <MessagesInner />
      </Suspense>
    </div>
  )
}
