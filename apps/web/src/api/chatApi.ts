import { useRuntimeConfig } from '#imports'
import { getGFetchHeaders as getHeader } from '~/utils/fetchUtils'
import {
  auctionSessionsResponseSchema,
  clarificationChoiceResponseSchema,
  clarificationListResponseSchema,
  createConversationResponseSchema,
  formDraftResponseSchema,
  messageListResponseSchema,
  resumeRunResponseSchema,
  sendMessageResponseSchema,
  visitorSessionResponseSchema,
  workflowRunResponseSchema,
  workflowRunsResponseSchema,
  type ClarificationChoiceRequest,
  type ConversationEvent,
  type ResumeFormInput,
  type SendMessageInput,
} from '@auction/contracts'
import { createConversationEventParser } from '../composables/runEvents'

export function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export class ChatRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string
  ) {
    super('Chat request failed (' + status + ')')
  }
}

async function check(response: Response) {
  if (response.ok) return
  const payload = await response.json().catch(() => null)
  throw new ChatRequestError(response.status, payload?.error?.code)
}

export function useChatApi() {
  const config = useRuntimeConfig()

  function headersFor(accept: string) {
    const headers = new Headers(getHeader(config.public))
    headers.set('Accept', accept)
    headers.delete('Content-Type')
    headers.delete('Last-Event-ID')
    return headers
  }

  async function request<T>(path: string, schema: { parse(value: unknown): T }, signal: AbortSignal, body?: object) {
    signal.throwIfAborted()
    const headers = headersFor('application/json')
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch('/api/' + path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    })
    await check(response)
    return schema.parse(await response.json())
  }

  return {
    subscribe: (sub: Subscription) => subscribeConversation(sub, () => headersFor('text/event-stream')),
    visitor: (signal: AbortSignal) => request('visitor-session', visitorSessionResponseSchema, signal, {}),
    create: (clientConversationId: string, signal: AbortSignal) =>
      request('conversations', createConversationResponseSchema, signal, { clientConversationId }),
    messages: (id: string, signal: AbortSignal, before?: number) =>
      request(
        `conversations/${id}/messages?` + (before ? `limit=1&beforeSequence=${before}` : 'limit=30'),
        messageListResponseSchema,
        signal
      ),
    send: (id: string, body: SendMessageInput, signal: AbortSignal) =>
      request(`conversations/${id}/messages`, sendMessageResponseSchema, signal, body),
    choices: (id: string, signal: AbortSignal) =>
      request(`conversations/${id}/clarifications`, clarificationListResponseSchema, signal),
    choose: (id: string, body: ClarificationChoiceRequest, signal: AbortSignal) =>
      request(`conversations/${id}/clarifications`, clarificationChoiceResponseSchema, signal, body),
    runs: (id: string, signal: AbortSignal) => request(`conversations/${id}/runs`, workflowRunsResponseSchema, signal),
    run: (id: string, signal: AbortSignal) => request(`runs/${id}`, workflowRunResponseSchema, signal),
    retry: (
      id: string,
      kind: 'question' | 'form',
      body: { requestId: string; taskId?: string; expectedSequence?: number },
      signal: AbortSignal
    ) => request(`runs/${id}/retry-${kind}`, workflowRunResponseSchema, signal, body),
    cancel: (id: string, signal: AbortSignal, expectedFormSequence?: number) =>
      request(`runs/${id}/cancel`, workflowRunResponseSchema, signal, { expectedFormSequence }),
    draft: (id: string, signal: AbortSignal) => request(`runs/${id}/form`, formDraftResponseSchema, signal),
    resume: (id: string, body: ResumeFormInput, signal: AbortSignal) =>
      request(`runs/${id}/resume`, resumeRunResponseSchema, signal, body),
    sessions: (page: number, signal: AbortSignal) =>
      request(`auction-sessions?page=${page}&pageSize=50&sort=startDesc`, auctionSessionsResponseSchema, signal),
  }
}

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected'
type Subscription = {
  id: string
  after: number
  signal: AbortSignal
  active(): boolean
  onState(state: ConnectionState): void
  onEvent(event: ConversationEvent, signal: AbortSignal): Promise<void>
}

async function readStream(sub: Subscription, headers: Headers) {
  const watchdog = new AbortController()
  const signal = AbortSignal.any([sub.signal, watchdog.signal])
  headers.set('Last-Event-ID', String(sub.after))
  headers.set('Cache-Control', 'no-cache')
  let timer: ReturnType<typeof setTimeout> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => watchdog.abort(), 45_000)
  }
  const cancel = () => {
    void reader?.cancel().catch(() => undefined)
  }
  touch()
  try {
    const response = await fetch(`/api/conversations/${sub.id}/events?after=${sub.after}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      signal,
    })
    await check(response)
    if (
      response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream' ||
      !response.body
    )
      throw new Error('Invalid event response')
    reader = response.body.getReader()
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    sub.onState('connected')
    const decoder = new TextDecoder()
    const parser = createConversationEventParser(sub.after)
    while (!signal.aborted) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) throw new Error('Interrupted event stream')
      touch()
      for (const event of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        await sub.onEvent(event, sub.signal)
        signal.throwIfAborted()
        sub.after = event.conversationSeq
      }
      if (parser.idle) return
    }
    signal.throwIfAborted()
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    watchdog.abort()
    await reader?.cancel().catch(() => undefined)
    reader?.releaseLock()
  }
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function subscribeConversation(sub: Subscription, createHeaders: () => Headers) {
  let failures = 0
  while (!sub.signal.aborted) {
    const before = sub.after
    try {
      sub.onState(failures ? 'reconnecting' : 'connecting')
      await readStream(sub, createHeaders())
      if (sub.signal.aborted) return
      if (!sub.active()) {
        sub.onState('idle')
        return
      }
    } catch (error) {
      if (sub.signal.aborted) return
      failures = sub.after !== before ? 1 : failures + 1
      if ((error instanceof ChatRequestError && [401, 403, 404].includes(error.status)) || failures > 5) {
        sub.onState('disconnected')
        throw error
      }
      sub.onState('reconnecting')
      await delay(Math.min(1000 * 2 ** (failures - 1), 10000), sub.signal)
    }
  }
}
