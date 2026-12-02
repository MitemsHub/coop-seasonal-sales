// Best-effort UI refreshes: no requests in hidden tabs and no overlapping polls.
// Return to the tab to refresh immediately, then resume the normal cadence.
export function startVisiblePolling(refresh, intervalMs) {
  let stopped = false
  let busy = false
  let timer

  const run = async () => {
    clearTimeout(timer)
    if (stopped || busy || document.visibilityState === 'hidden') return
    busy = true
    try {
      await refresh()
    } catch {
      // A transient refresh failure must not stop future attempts.
    } finally {
      busy = false
      if (!stopped && document.visibilityState !== 'hidden') {
        timer = setTimeout(run, intervalMs)
      }
    }
  }

  document.addEventListener('visibilitychange', run)
  run()
  return () => {
    stopped = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', run)
  }
}
