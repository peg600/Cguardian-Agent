import { afterEach, expect, it, vi } from 'vitest'
import { getGFetchHeaders as getHeader } from '~/utils/fetchUtils'
import { useChatApi, requestId } from '../src/api/chatApi'

vi.mock('~/utils/fetchUtils', () => ({ getGFetchHeaders: vi.fn() }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it('keeps shared headers unchanged and applies content type only to JSON writes', async () => {
  const shared = new Headers({
    'X-Host': 'yes',
    Accept: 'text/html',
    'Content-Type': 'text/plain',
    'Last-Event-ID': '63',
  })
  vi.mocked(getHeader).mockReturnValue(shared)
  const calls: Headers[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    calls.push(new Headers(init.headers))
    return Response.json(
      path.endsWith('/visitor-session') ? { data: { expiresAt: '2026-02-01T00:00:00Z' } } : { data: [] }
    )
  })
  const { signal } = new AbortController()
  const chatApi = useChatApi()
  await chatApi.visitor(signal)
  await chatApi.choices('current', signal)
  expect(getHeader).toHaveBeenCalledTimes(2)
  expect(getHeader).toHaveBeenCalledWith({ site: 'test' })
  for (const headers of calls) {
    expect(headers.get('X-Host')).toBe('yes')
    expect(headers.get('Accept')).toBe('application/json')
    expect(headers.has('Last-Event-ID')).toBe(false)
  }
  expect(calls[0]?.get('Content-Type')).toBe('application/json')
  expect(calls[1]?.has('Content-Type')).toBe(false)
  expect(shared.get('Content-Type')).toBe('text/plain')
  expect(shared.get('Accept')).toBe('text/html')
  expect(shared.get('Last-Event-ID')).toBe('63')
})

it('reads fresh host headers and keeps the acknowledged cursor on reconnect', async () => {
  vi.useFakeTimers()
  vi.mocked(getHeader).mockReturnValueOnce({ 'X-Host': 'first' }).mockReturnValueOnce({ 'X-Host': 'second' })
  const calls: Headers[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    calls.push(new Headers(init.headers))
    if (calls.length === 1) throw new TypeError('Disconnected')
    return new Response('event: idle\ndata: {}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  const work = useChatApi().subscribe({
    id: 'current',
    after: 4,
    signal: new AbortController().signal,
    active: () => false,
    onState: vi.fn(),
    onEvent: vi.fn(),
  })
  await vi.advanceTimersByTimeAsync(1000)
  await work
  expect(calls.map(headers => headers.get('X-Host'))).toEqual(['first', 'second'])
  for (const headers of calls) {
    expect(headers.get('Last-Event-ID')).toBe('4')
    expect(headers.get('Accept')).toBe('text/event-stream')
    expect(headers.has('Content-Type')).toBe(false)
  }
})

it('creates a v4 request ID in a webview without randomUUID', () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
  expect(requestId()).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
})
