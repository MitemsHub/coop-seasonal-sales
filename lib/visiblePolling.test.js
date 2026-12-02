import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startVisiblePolling } from './visiblePolling'

let stop
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
})
afterEach(() => {
  stop?.()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const visibility = (state) => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('startVisiblePolling', () => {
  it('waits for a hidden mount to become visible', async () => {
    visibility('hidden')
    const refresh = vi.fn()
    stop = startVisiblePolling(refresh, 1000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refresh).not.toHaveBeenCalled()
    visibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('does not overlap slow requests, even across visibility changes', async () => {
    let finish
    const refresh = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    stop = startVisiblePolling(refresh, 1000)
    await vi.advanceTimersByTimeAsync(5000)
    visibility('hidden')
    visibility('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(1000)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('does not restart after cleanup with a request still in flight', async () => {
    let finish
    const refresh = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    stop = startVisiblePolling(refresh, 1000)
    stop()
    finish()
    await vi.advanceTimersByTimeAsync(5000)
    visibility('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('continues after a failed request', async () => {
    const refresh = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    stop = startVisiblePolling(refresh, 1000)
    await vi.advanceTimersByTimeAsync(1000)
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})
