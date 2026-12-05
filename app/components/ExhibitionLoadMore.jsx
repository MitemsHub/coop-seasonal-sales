'use client'

// app/components/ExhibitionLoadMore.jsx
// The end of a paged shelf: the next page arrives when this scrolls into view,
// with a button for anyone who prefers to click, and an honest count of what is
// on screen. Used by the shop, the all-products page and a stand's hub so the
// three never page differently.
import { useEffect, useRef } from 'react'

export default function ExhibitionLoadMore({ hasMore, loadingMore, loadMore, loaded, total }) {
  const sentinelRef = useRef(null)

  useEffect(() => {
    const node = sentinelRef.current
    if (!node || !hasMore) return undefined
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore()
      },
      { rootMargin: '600px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loadMore, loaded])

  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      {hasMore ? (
        <button
          type="button"
          onClick={loadMore}
          disabled={loadingMore}
          className="inline-flex h-10 min-w-[12rem] items-center justify-center rounded-lg border border-brand bg-brand px-4 text-chips font-semibold text-on-accent transition-colors duration-200 ease-sakani hover:bg-brand-hover disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
        >
          {loadingMore ? 'Loading more…' : `Load ${Math.min(24, Math.max(0, total - loaded))} more`}
        </button>
      ) : (
        <span className="text-chips text-muted">That&rsquo;s the whole shelf.</span>
      )}
      <span className="text-chips text-muted tabular-nums">
        Showing {loaded.toLocaleString()} of {total.toLocaleString()}
      </span>
      <span ref={sentinelRef} aria-hidden="true" className="h-px w-full" />
    </div>
  )
}
