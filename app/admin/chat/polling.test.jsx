import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AdminChatPage from './page'

const { channels, removeChannel } = vi.hoisted(() => ({ channels: [], removeChannel: vi.fn() }))
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'admin', name: 'Admin' } }) }))
vi.mock('next/link', () => ({ default: ({ children, ...props }) => <a {...props}>{children}</a> }))
vi.mock('../../../lib/supabaseClient', () => ({
  createClient: () => ({
    channel: (name) => {
      const channel = { name, handlers: [], on: vi.fn(), subscribe: vi.fn() }
      channel.on.mockImplementation((type, filter, handler) => {
        channel.handlers.push({ filter, handler })
        return channel
      })
      channel.subscribe.mockReturnValue(channel)
      channels.push(channel)
      return channel
    },
    removeChannel,
  }),
}))

beforeEach(() => {
  vi.useFakeTimers()
  channels.length = 0
  removeChannel.mockClear()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({
      ok: true, count: 0, messages: [],
      conversations: [{ sender_id: 'member-1', sender_name: 'Test member', last_message: 'Hello', unread_count: 0 }],
    }),
  })))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('uses a 60s fallback, pauses it when hidden, and keeps realtime delivery', async () => {
  const view = render(<AdminChatPage />)
  await act(async () => {})
  expect(fetch).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByText('Test member'))
  await act(async () => {})
  const calls = fetch.mock.calls.length // includes the thread load and mark-as-read
  await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
  expect(fetch).toHaveBeenCalledTimes(calls)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(fetch).toHaveBeenCalledTimes(calls + 3)

  const thread = channels.find((c) => c.name === 'admin-chat-thread-member-1')
  act(() => thread.handlers[0].handler({ new: {
    id: 1, sender_type: 'member', sender_id: 'member-1', message: 'Instant delivery',
    created_at: new Date().toISOString(),
  } }))
  expect(screen.getByText('Instant delivery')).toBeTruthy()

  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  act(() => document.dispatchEvent(new Event('visibilitychange')))
  await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
  expect(fetch).toHaveBeenCalledTimes(calls + 3)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  act(() => document.dispatchEvent(new Event('visibilitychange')))
  await act(async () => {})
  expect(fetch).toHaveBeenCalledTimes(calls + 6)
  view.unmount()
  expect(removeChannel).toHaveBeenCalledTimes(2)
})
