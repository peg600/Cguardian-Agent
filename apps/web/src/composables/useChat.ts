import { onScopeDispose, ref, shallowRef } from 'vue'
import {
  clarificationChoiceRequestSchema,
  type Clarification,
  type ClarificationChoiceRequest,
  type ConversationMessage,
} from '@auction/contracts'
import { requestId, useChatApi, ChatRequestError } from '../api/chatApi'
import { useWorkflow } from './useWorkflow'
import { useConsultationForm } from './useConsultationForm'
import { useAnswerTiming } from './useAnswerTiming'
import { formErrorMessages } from './form-error-messages'

const conflicts = new Map([
  ['RUN_ACTIVE', '请等待上一条消息处理完成，或先取消本次回答。'],
  ['CHOICE_TARGET_REQUIRED', '请在对应问题下点击选项继续查询。预约草稿不会变更。'],
  ['FORM_INTERRUPT_CONFLICT', '预约状态已更新，请核对最新草稿后重试。'],
  ...formErrorMessages,
  ['FORM_RESUME_LIMIT', '草稿的续填次数已达上限，请取消后重新预约。'],
  ['CONVERSATION_FULL', '本次咨询已达到消息上限，请关闭后重新打开。'],
])
function describeError(cause: unknown) {
  if (cause instanceof ChatRequestError) {
    if (cause.status === 403) return '当前访问地址未获客服服务授权。'
    if (cause.status === 429) return '操作过于频繁，请稍后再试。'
    if (cause.status === 409 || cause.status === 422)
      return conflicts.get(cause.code ?? '') ?? '请核对当前问题和预约内容后再试。'
    return '客服服务暂时不可用，请稍后重试。'
  }
  if (cause instanceof DOMException && cause.name === 'TimeoutError') return '请求超时，请使用相同内容重试。'
  return '连接失败或响应格式不正确，请稍后重试。'
}

type Operation = 'send' | 'refresh' | 'choice' | 'clarifications'

export function useChat() {
  const chatApi = useChatApi()
  const messages = shallowRef<ConversationMessage[]>([])
  const draft = ref('')
  const sending = ref(false)
  const sendError = ref('')
  const refreshError = ref('')
  const expired = ref(false)
  const clarifications = shallowRef<Clarification[]>([])
  const choosing = shallowRef<ClarificationChoiceRequest | null>(null)
  const choiceError = ref('')
  const clarificationError = ref('')
  const jobs = new Map<Operation, AbortController>()
  let conversationId = ''
  let clientConversationId = ''
  let pending: { content: string; clientMessageId: string; submittedAt: number } | undefined
  let disposed = false

  const workflow = useWorkflow({
    onUnauthorized: expire,
    onTerminal: refreshMessages,
    onWaitingPreview: loadClarifications,
    onRuns: runs => consultation.load(conversationId, runs),
  })
  const consultation = useConsultationForm({
    isBusy: () => workflow.busyForChanges.value || sending.value || !!choosing.value,
    onUnauthorized: expire,
    onAction: workflow.beginAction,
    onAccepted: async (id, run) => {
      if (disposed || id !== conversationId) return
      workflow.trackAccepted(id, run.id, run.userMessageId, Date.now())
      await workflow.load(id, run.id)
    },
  })
  const { answerTiming, clearAnswerTiming } = useAnswerTiming(messages, workflow)

  function cancel(key: Operation) {
    jobs.get(key)?.abort()
    jobs.delete(key)
  }
  function start(key: Operation) {
    cancel(key)
    const job = new AbortController()
    jobs.set(key, job)
    return job
  }
  const current = (key: Operation, job: AbortController) => !disposed && jobs.get(key) === job
  function finish(key: Operation, job: AbortController) {
    if (current(key, job)) jobs.delete(key)
  }
  function dispose() {
    disposed = true
    for (const key of jobs.keys()) cancel(key)
    workflow.reset()
    consultation.reset()
    clearAnswerTiming()
    conversationId = ''
    clientConversationId = ''
    messages.value = []
    clarifications.value = []
    choosing.value = null
    pending = undefined
    draft.value = ''
    sending.value = false
  }
  function expire() {
    dispose()
    expired.value = true
  }
  onScopeDispose(dispose)

  async function initialize(signal: AbortSignal) {
    if (conversationId) return
    clientConversationId ||= requestId()
    await chatApi.visitor(signal)
    signal.throwIfAborted()
    const created = await chatApi.create(clientConversationId, signal)
    signal.throwIfAborted()
    conversationId = created.data.id
    await workflow.load(conversationId)
    signal.throwIfAborted()
  }

  function merge(incoming: ConversationMessage[]) {
    if (incoming.some(m => m.conversationId !== conversationId)) throw Error('Unexpected message owner')
    const byId = new Map(messages.value.map(m => [m.id, m]))
    for (const message of incoming) byId.set(message.id, message)
    messages.value = [...byId.values()].sort((a, b) => a.sequence - b.sequence)
  }

  async function refreshMessages(runId?: string) {
    if (disposed || !conversationId) return false
    const job = start('refresh')
    refreshError.value = ''
    try {
      const result = await chatApi.messages(conversationId, job.signal)
      if (!current('refresh', job)) return false
      merge(result.data)
      void loadClarifications()
      // 重试可能改写最近一页以外的回答
      const original = runId && messages.value.find(m => m.runId === runId && m.isFinalAnswer)
      if (original && !result.data.some(m => m.id === original.id)) {
        const page = await chatApi.messages(conversationId, job.signal, original.sequence + 1)
        if (!current('refresh', job)) return false
        merge(page.data.filter(m => m.id === original.id))
      }
      return true
    } catch (cause) {
      if (current('refresh', job)) {
        if (cause instanceof ChatRequestError && cause.status === 401) expire()
        else refreshError.value = '暂时无法更新回答。'
      }
      return false
    } finally {
      finish('refresh', job)
    }
  }

  async function loadClarifications() {
    if (disposed || !conversationId) return
    const job = start('clarifications')
    try {
      const response = await chatApi.choices(conversationId, job.signal)
      if (!current('clarifications', job)) return
      clarifications.value = response.data
      clarificationError.value = ''
    } catch (cause) {
      if (!current('clarifications', job)) return
      if (cause instanceof ChatRequestError && cause.status === 401) expire()
      else clarificationError.value = '暂时无法读取可选项。'
    } finally {
      finish('clarifications', job)
    }
  }

  function discardChoice({ runId, taskId, version }: Clarification) {
    cancel('clarifications')
    clarifications.value = clarifications.value.filter(
      c => c.runId !== runId || c.taskId !== taskId || c.version !== version
    )
  }

  async function choose(item: Clarification, choiceId: string) {
    const id = conversationId
    if (
      !id ||
      choosing.value ||
      clarificationError.value ||
      sending.value ||
      consultation.submitting.value ||
      workflow.busyForChanges.value ||
      workflow.cancelling.value ||
      !clarifications.value.includes(item) ||
      !item.choices.some(candidate => candidate.id === choiceId)
    )
      return
    if (Date.parse(item.expiresAt) <= Date.now()) {
      choiceError.value = '本次选择已过期，请重新提问。'
      discardChoice(item)
      void loadClarifications()
      return
    }
    const { runId, taskId, version } = item
    const body = clarificationChoiceRequestSchema.parse({ runId, taskId, version, choiceId })
    const submittedAt = Date.now()
    const job = start('choice')
    choosing.value = body
    choiceError.value = ''
    workflow.beginAction()
    try {
      const result = await chatApi.choose(id, body, job.signal)
      if (!current('choice', job)) return
      if (result.runId !== runId) throw new Error('Unexpected clarification target')
      discardChoice(item)
      await workflow.followClarification(runId, submittedAt)
      if (current('choice', job) && !workflow.active.value) void refreshMessages(runId)
    } catch (cause) {
      if (!current('choice', job)) return
      if (cause instanceof ChatRequestError && cause.status === 401) return expire()
      if (cause instanceof ChatRequestError && cause.code === 'RUN_ACTIVE') {
        choiceError.value = describeError(cause)
      } else {
        const stale = cause instanceof ChatRequestError && [404, 409, 410].includes(cause.status)
        if (stale) discardChoice(item)
        choiceError.value = stale
          ? '本次选择已更新或过期，请核对当前回答。'
          : '暂时无法确认选择结果，请核对当前回答后再试。'
        // 请求超时后先核对选项版本
        void refreshMessages(runId)
      }
    } finally {
      if (current('choice', job)) choosing.value = null
      finish('choice', job)
    }
  }

  function updateDraft(value: string) {
    if (disposed || sending.value) return
    if (pending?.content !== value.trim()) pending = undefined
    draft.value = value
    sendError.value = ''
  }

  async function sendMessage() {
    if (
      disposed ||
      sending.value ||
      choosing.value ||
      workflow.busy.value ||
      workflow.cancelling.value ||
      consultation.submitting.value
    )
      return
    const content = draft.value.trim()
    if (!content || content.length > 4000) return
    const job = start('send')
    sending.value = true
    sendError.value = ''
    choiceError.value = ''
    const hasOpenForm = workflow.runs.value.some(run => run.status === 'waiting_input' && !!run.interruptId)
    clearAnswerTiming()
    if (!pending && !hasOpenForm) answerTiming.value = { started: performance.now() }
    try {
      // 重发同一条消息时复用幂等键
      pending ??= { content, clientMessageId: requestId(), submittedAt: Date.now() }
      const { clientMessageId, submittedAt } = pending
      await initialize(job.signal)
      if (!current('send', job)) return
      workflow.beginAction()
      const result = await chatApi.send(conversationId, { clientMessageId, content }, job.signal)
      if (!current('send', job)) return
      if (result.data.clientMessageId !== clientMessageId) throw Error('Mismatched message')
      merge([result.data])
      pending = undefined
      draft.value = ''
      if (result.runId) {
        if (!hasOpenForm && !result.duplicate && answerTiming.value)
          answerTiming.value = {
            started: answerTiming.value.started,
            runId: result.runId,
            sequence: result.data.sequence,
          }
        else clearAnswerTiming()
        workflow.trackAccepted(conversationId, result.runId, result.data.id, submittedAt)
        if (result.duplicate) void workflow.load(conversationId, result.runId)
        if (consultation.editable.value || result.duplicate) void refreshMessages(result.runId)
      } else {
        clearAnswerTiming()
        if (result.processing === 'not_configured') sendError.value = '当前无法自动回复，请稍后再试。'
        void refreshMessages()
      }
    } catch (cause) {
      if (!current('send', job)) return
      clearAnswerTiming(
        cause instanceof DOMException && cause.name === 'TimeoutError' ? 'response_wait_timeout' : undefined
      )
      if (cause instanceof ChatRequestError) {
        if (cause.status === 401) return expire()
        if (cause.code === 'CHOICE_TARGET_REQUIRED') void loadClarifications()
        if (
          conversationId &&
          ['RUN_ACTIVE', 'FORM_VERSION_CONFLICT', 'FORM_INTERRUPT_CONFLICT'].includes(cause.code ?? '')
        )
          void workflow.load(conversationId)
      }
      sendError.value = describeError(cause)
    } finally {
      if (current('send', job)) sending.value = false
      finish('send', job)
    }
  }
  return {
    messages,
    draft,
    sending,
    sendError,
    expired,
    refreshError,
    clarifications,
    choosing,
    clarificationError,
    choiceError,
    choose,
    loadClarifications,
    updateDraft,
    sendMessage,
    refreshMessages,
    workflow,
    consultation,
  }
}
