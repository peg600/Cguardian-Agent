import { computed, ref, shallowRef } from 'vue'
import { type ConversationEvent, type RunEvent, type WorkflowRun } from '@auction/contracts'
import { requestId, useChatApi, ChatRequestError, type ConnectionState } from '../api/chatApi'

const terminal = (run: WorkflowRun) => !['queued', 'running'].includes(run.status)
const terminalEventTypes = ['run.completed', 'run.failed', 'run.cancelled', 'run.waiting_input']

export function useWorkflow(options: {
  onUnauthorized(): void
  onTerminal(runId?: string): Promise<void | boolean>
  onWaitingPreview?(): void
  onRuns?(runs: WorkflowRun[]): Promise<void>
}) {
  const chatApi = useChatApi()
  const run = shallowRef<WorkflowRun | null>(null)
  const runs = shallowRef<WorkflowRun[]>([])
  const events = shallowRef<RunEvent[]>([])
  const partialAnswer = ref('')
  const waitingPreviews = ref<Record<string, string>>({})
  const answerKind = ref<'substantive' | 'no_evidence' | 'feedback'>()
  const responseWaitExpired = ref(false)
  const loading = ref(false)
  const cancelling = ref(false)
  const retryingQuestion = ref(false)
  const error = ref('')
  const connection = ref<ConnectionState>('idle')
  const active = computed(() => !!run.value && !terminal(run.value))
  const busyForChanges = computed(() => loading.value || retryingQuestion.value || active.value)
  const busy = computed(() => retryingQuestion.value || (busyForChanges.value && !responseWaitExpired.value))
  const canRetryQuestion = computed(
    () => run.value?.retryableQuestion === true && ['failed', 'waiting_input'].includes(run.value.status)
  )
  const parkedForm = computed(() => runs.value.find(item => item.retryableForm))
  let lifecycle = new AbortController()
  let stream: AbortController | undefined
  let conversationId = ''
  let cursor = 0
  let lastActionCursor = 0
  const lastSeen = new Map<string, number>()
  let sourceMessageId: string | undefined
  let pendingRetry:
    | {
        runId: string
        sequence: number
        taskId: string | undefined
        requestId: string
        submittedAt: number
      }
    | undefined
  let localDeadline: number | undefined
  let waitTimer: ReturnType<typeof setTimeout> | undefined
  let finalAnswerReceived = false

  function clearAnswer() {
    partialAnswer.value = ''
    answerKind.value = undefined
    finalAnswerReceived = false
  }
  function reset() {
    waitingPreviews.value = {}
    lifecycle.abort()
    stream?.abort()
    stream = undefined
    lifecycle = new AbortController()
    run.value = null
    runs.value = []
    events.value = []
    clearAnswer()
    responseWaitExpired.value = false
    clearTimeout(waitTimer)
    localDeadline = undefined
    loading.value = false
    cancelling.value = false
    retryingQuestion.value = false
    error.value = ''
    connection.value = 'idle'
    conversationId = ''
    sourceMessageId = undefined
    pendingRetry = undefined
    cursor = 0
    lastActionCursor = 0
    lastSeen.clear()
  }
  function armResponseWait(current: WorkflowRun | null) {
    clearTimeout(waitTimer)
    const deadline = current?.responseDeadlineAt ? Date.parse(current.responseDeadlineAt) : (localDeadline ?? Infinity)
    const remaining = current && !terminal(current) ? deadline - Date.now() : Infinity
    responseWaitExpired.value = remaining <= 0
    if (Number.isFinite(remaining) && remaining > 0)
      waitTimer = setTimeout(() => (responseWaitExpired.value = true), remaining)
  }
  function select(current: WorkflowRun | null) {
    if (current?.id !== run.value?.id) {
      events.value = []
      clearAnswer()
    }
    run.value = current
    armResponseWait(current)
  }
  function remember(current: WorkflowRun) {
    runs.value = [current, ...runs.value.filter(item => item.id !== current.id)].slice(0, 20)
  }
  function report(cause: unknown) {
    if (cause instanceof ChatRequestError && cause.status === 401) {
      options.onUnauthorized()
      return
    }
    error.value =
      cause instanceof ChatRequestError && cause.status === 404
        ? '此会话不存在或不属于当前身份。'
        : '运行状态暂时无法读取，请重试连接。后台任务不会因页面断线自动取消。'
  }
  function showEvent(event: RunEvent) {
    if (event.type === 'run.started') {
      events.value = []
      clearAnswer()
    }
    events.value = [...events.value, event].slice(-80)
    if (event.type.startsWith('answer.preview')) {
      if (finalAnswerReceived) return
      partialAnswer.value = event.message ?? ''
      answerKind.value =
        event.type === 'answer.preview.feedback'
          ? 'feedback'
          : event.type === 'answer.preview.no_evidence'
            ? 'no_evidence'
            : 'substantive'
    } else if (['answer.delta', 'answer.no_evidence', 'answer.feedback'].includes(event.type)) {
      finalAnswerReceived = true
      partialAnswer.value = event.message ?? ''
      answerKind.value =
        event.type === 'answer.no_evidence'
          ? 'no_evidence'
          : event.type === 'answer.feedback'
            ? 'feedback'
            : 'substantive'
    }
  }
  function pendingRun(id: string, messageId: string, at: string): WorkflowRun {
    return {
      id,
      conversationId,
      userMessageId: messageId,
      status: 'queued',
      createdAt: at,
      updatedAt: at,
      lastEventSequence: 0,
      errorCode: null,
      errorMessage: null,
      interruptId: null,
    }
  }
  async function applyEvent(event: ConversationEvent, signal: AbortSignal) {
    if ((lastSeen.get(event.runId) ?? 0) < event.conversationSeq) {
      const known = runs.value.find(item => item.id === event.runId)

      // 预约暂停时仍可重试查询
      const wasWaiting = known?.status === 'waiting_input'
      const stillWaiting =
        wasWaiting &&
        (event.type !== 'run.started' || (await chatApi.run(event.runId, signal)).data.status === 'waiting_input')
      if (signal.aborted) return
      const current = {
        ...(known ?? pendingRun(event.runId, event.userMessageId, event.createdAt)),
        userMessageId: event.userMessageId,
        status: stillWaiting ? ('waiting_input' as const) : ('running' as const),
        lastEventSequence: event.seq,
        updatedAt: event.createdAt,
      }
      remember(current)
      if (current.status === 'waiting_input' && event.type.startsWith('answer.preview') && event.message)
        waitingPreviews.value[current.id] = event.message
      if (current.status !== 'waiting_input' || current.id === run.value?.id || !active.value) {
        select(current)
        showEvent(event)
      }
      lastSeen.set(event.runId, event.conversationSeq)
    }
    const waitingProgress =
      event.type.startsWith('answer.preview') &&
      runs.value.some(item => item.id === event.runId && item.status === 'waiting_input')
    if (!terminalEventTypes.includes(event.type) && !waitingProgress) return
    const latest = await chatApi.run(event.runId, signal)
    if (signal.aborted) return
    if (latest.data.id !== event.runId || latest.data.conversationId !== conversationId)
      throw new Error('Unexpected run status')
    remember(latest.data)
    if (latest.data.status !== 'waiting_input') delete waitingPreviews.value[event.runId]
    if (run.value?.id === event.runId) select(latest.data)
    if (waitingProgress) {
      options.onWaitingPreview?.()
      return
    }
    const persisted = await options.onTerminal(event.runId)
    if (signal.aborted) return
    if (run.value?.id === event.runId && latest.data.errorCode !== 'RUN_TIMEOUT' && persisted !== false)
      partialAnswer.value = ''
    await options.onRuns?.(runs.value)
  }

  async function follow(controller: AbortController) {
    const { signal } = controller
    try {
      await chatApi.subscribe({
        id: conversationId,
        after: cursor,
        signal,
        active: () => active.value,
        onState(state) {
          connection.value = state
          if (state === 'connected') error.value = ''
        },
        async onEvent(event, scope) {
          await applyEvent(event, scope)
          if (!scope.aborted) cursor = event.conversationSeq
        },
      })
    } catch (cause) {
      if (!signal.aborted) report(cause)
    } finally {
      if (stream === controller) stream = undefined
    }
  }
  function ensureStream() {
    if (!conversationId || stream) return
    stream = new AbortController()
    void follow(stream)
  }
  function beginAction() {
    lastActionCursor = cursor
    ensureStream()
  }
  async function load(id: string, preferredRunId?: string) {
    const initial = conversationId !== id
    if (initial) {
      reset()
      conversationId = id
    }
    const signal = lifecycle.signal
    const before = cursor
    loading.value = true
    try {
      const snapshot = await chatApi.runs(id, signal)
      if (signal.aborted) return
      // 只用首次快照初始化游标
      if (initial) cursor = snapshot.eventCursor
      if (initial || before === cursor) {
        runs.value = snapshot.data
        const latestAnswer = snapshot.data.find(item => item.status !== 'waiting_input')
        const chosen =
          snapshot.data.find(item => !terminal(item)) ??
          snapshot.data.find(item => item.userMessageId === sourceMessageId) ??
          snapshot.data.find(item => item.id === preferredRunId) ??
          (latestAnswer?.retryableQuestion ? latestAnswer : undefined) ??
          snapshot.data[0] ??
          null
        select(chosen)
        for (const item of snapshot.previews) {
          if (item.message && snapshot.data.some(r => r.id === item.runId && r.status === 'waiting_input'))
            waitingPreviews.value[item.runId] = item.message
        }
        const preview = snapshot.previews?.find(item => item.runId === chosen?.id)
        if (preview && !partialAnswer.value) showEvent(preview)
      }
      if (active.value || run.value?.status === 'waiting_input') ensureStream()
      await options.onRuns?.(runs.value)
    } catch (cause) {
      if (!signal.aborted) report(cause)
    } finally {
      if (!signal.aborted) loading.value = false
    }
  }
  function trackAccepted(id: string, runId: string, messageId: string, submittedAt: number) {
    if (conversationId !== id) {
      reset()
      conversationId = id
    }
    sourceMessageId = messageId
    localDeadline = submittedAt + 15000
    const observedRun = runs.value.find(
      item => (item.id === runId || item.userMessageId === messageId) && (lastSeen.get(item.id) ?? 0) > lastActionCursor
    )
    if (!observedRun) {
      const known = runs.value.find(item => item.id === runId)
      const queued = {
        ...(known ?? pendingRun(runId, messageId, new Date(submittedAt).toISOString())),
        status: 'queued' as const,
      }
      remember(queued)
      events.value = []
      clearAnswer()
      select(queued)
    } else armResponseWait(run.value)
    ensureStream()
  }
  async function reconnect() {
    if (!conversationId || loading.value) return
    const signal = lifecycle.signal
    const id = run.value?.id
    error.value = ''
    // 已确认的等待事件不会重放，需重新拉取草稿
    await load(conversationId, id)
    if (signal.aborted) return
    ensureStream()
    await options.onTerminal(id)
  }
  // 选择澄清项只恢复查询，不提交预约
  async function followClarification(runId: string, submittedAt: number) {
    sourceMessageId = undefined
    localDeadline = submittedAt + 15000
    ensureStream()
    await load(conversationId, runId)
  }
  async function retryQuestion(taskId?: string) {
    if (run.value && canRetryQuestion.value) await retry(run.value, 'question', taskId)
  }
  async function retryForm() {
    if (parkedForm.value) await retry(parkedForm.value, 'form')
  }
  async function retry(target: WorkflowRun, kind: 'question' | 'form', taskId?: string) {
    if (busyForChanges.value || cancelling.value) return
    const signal = lifecycle.signal
    const id = target.id
    const sequence = target.lastEventSequence
    if (pendingRetry?.runId !== id || pendingRetry.sequence !== sequence || pendingRetry.taskId !== taskId)
      pendingRetry = {
        runId: id,
        sequence,
        taskId,
        requestId: requestId(),
        submittedAt: Date.now(),
      }
    const pending = pendingRetry
    retryingQuestion.value = true
    error.value = ''
    beginAction()
    try {
      const result = await chatApi.retry(
        id,
        kind,
        {
          requestId: pending.requestId,
          ...(taskId && { taskId }),
          ...(kind === 'form' && { expectedSequence: sequence }),
        },
        signal
      )
      if (signal.aborted) return
      pendingRetry = undefined
      trackAccepted(conversationId, id, target.formResumeMessageId ?? target.userMessageId, pending.submittedAt)
      if (terminal(result.data)) await load(conversationId, id)
    } catch (cause) {
      if (!signal.aborted) {
        if (cause instanceof ChatRequestError && cause.status === 401) report(cause)
        else
          error.value =
            kind === 'form'
              ? '预约恢复请求未完成，可以再次重试或重新连接。'
              : '问答重试请求未完成，可以再次重试或重新连接。'
      }
    } finally {
      if (!signal.aborted) retryingQuestion.value = false
    }
  }
  async function cancelRun() {
    if (run.value && ['queued', 'running', 'waiting_input'].includes(run.value.status)) await cancel(run.value.id)
  }
  async function cancelParkedForm() {
    if (parkedForm.value && !busyForChanges.value) await cancel(parkedForm.value.id, parkedForm.value.lastEventSequence)
  }
  async function cancel(id: string, expectedFormSequence?: number) {
    if (cancelling.value) return
    const signal = lifecycle.signal
    cancelling.value = true
    beginAction()
    try {
      const result = await chatApi.cancel(id, signal, expectedFormSequence)
      if (signal.aborted) return
      remember(result.data)
      select(result.data)
      error.value = ''
    } catch (cause) {
      if (!signal.aborted) report(cause)
    } finally {
      if (!signal.aborted) cancelling.value = false
    }
  }
  return {
    run,
    runs,
    events,
    partialAnswer,
    waitingPreviews,
    answerKind,
    responseWaitExpired,
    loading,
    cancelling,
    retryingQuestion,
    canRetryQuestion,
    error,
    connection,
    active,
    busy,
    busyForChanges,
    load,
    beginAction,
    trackAccepted,
    followClarification,
    reset,
    reconnect,
    cancelRun,
    retryQuestion,
    parkedForm,
    retryForm,
    cancelParkedForm,
  }
}
