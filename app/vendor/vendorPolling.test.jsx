import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import VendorLayout from './layout'
import VendorDashboardPage from './dashboard/page'

const { router } = vi.hoisted(() => ({ router: { push: vi.fn(), replace: vi.fn() } }))
vi.mock('next/navigation', () => ({
  usePathname: () => '/vendor/dashboard',
  useRouter: () => router,
}))
vi.mock('next/link', () => ({ default: ({ children, ...props }) => <a {...props}>{children}</a> }))
vi.mock('../components/CycleTag', () => ({ default: () => null }))
vi.mock('../components/DeskNotificationsToaster', () => ({ default: () => null }))
vi.mock('../components/DeskNotificationBell', () => ({ default: () => null }))
vi.mock('../components/StockOutDialog', () => ({ default: () => null }))
vi.mock('../components/ui/Breadcrumbs', () => ({ default: () => null }))
vi.mock('../components/ui/AnimatedNumber', () => ({ default: ({ value }) => <span>{value}</span> }))

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.stubGlobal('fetch', vi.fn(async (url) => ({
    ok: true,
    json: async () => url === '/api/vendor/session'
      ? { ok: true, vendor: { name: 'Test stand' }, cycle: { name: 'Test season', status: 'active' } }
      : { ok: true, stats: { orders: {}, revenue: 0 } },
  })))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('uses one session refresh for both the layout and dashboard and pauses when hidden', async () => {
  const view = render(<VendorLayout><VendorDashboardPage /></VendorLayout>)
  await act(async () => {})
  expect(screen.getAllByText('Test stand')).toHaveLength(2)
  const sessionCalls = () => fetch.mock.calls.filter(([url]) => url === '/api/vendor/session').length
  expect(sessionCalls()).toBe(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(sessionCalls()).toBe(2)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  act(() => document.dispatchEvent(new Event('visibilitychange')))
  await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
  expect(sessionCalls()).toBe(2)
  fetch.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ ok: true, vendor: { name: 'Test stand' }, cycle: { name: 'Test season', status: 'closed' } }),
  }))
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  act(() => document.dispatchEvent(new Event('visibilitychange')))
  await act(async () => {})
  expect(sessionCalls()).toBe(3)
  expect(screen.getByText('The Exhibition is closed')).toBeTruthy()
  expect(screen.getAllByText('Closed')).toHaveLength(2)
  view.unmount()
})
