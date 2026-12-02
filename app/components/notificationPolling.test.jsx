import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DeskNotificationsToaster from './DeskNotificationsToaster'
import DeskNotificationBell from './DeskNotificationBell'
import NotificationBell from './NotificationBell'
import StockOutDialog from './StockOutDialog'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('./ui/Toast', () => ({ useToast: () => toast }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ ok: true, notifications: [], products: [], unread: 0 }),
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const flush = async () => { await act(async () => {}) }

for (const [name, Component, props] of [
  ['desk toasts', DeskNotificationsToaster, { audience: 'vendor' }],
  ['desk bell', DeskNotificationBell, { audience: 'vendor' }],
  ['member bell', NotificationBell, { memberId: 'member-1' }],
  ['stock-out dialog', StockOutDialog, {}],
]) {
  describe(name, () => {
    it('stops background requests and refreshes once on return', async () => {
      const view = render(<Component {...props} />)
      await flush()
      expect(fetch).toHaveBeenCalledTimes(1)
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
      expect(fetch).toHaveBeenCalledTimes(1)
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      await flush()
      expect(fetch).toHaveBeenCalledTimes(2)
      view.unmount()
      await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
      expect(fetch).toHaveBeenCalledTimes(2)
    })
  })
}
