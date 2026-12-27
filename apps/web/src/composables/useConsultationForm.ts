import { computed, ref, shallowRef } from 'vue'
import { formErrorMessages } from './form-error-messages'
import {
  resumeFormSchema,
  type ConsultationPatch,
  type FormDraft,
  type ResumeFormInput,
  type WorkflowRun,
} from '@auction/contracts'
import { requestId, useChatApi, ChatRequestError } from '../api/chatApi'

export function useConsultationForm(options: {
  isBusy(): boolean
  onUnauthorized(): void
  onAction?(): void
  onAccepted(conversationId: string, run: WorkflowRun): Promise<void>
}) {
  const chatApi = useChatApi()
  const draft = shallowRef<FormDraft | null>(null)
  const formRun = shallowRef<WorkflowRun | null>(null)
  const loading = ref(false)
  const submitting = ref(false)
  const error = ref('')
  const notice = ref('')
  const editable = computed(
    () =>
      !!draft.value &&
      !loading.value &&
      ['collecting', 'ready'].includes(draft.value.status) &&
      formRun.value?.status === 'waiting_input'
  )
  let conversationId = ''
  let generation = 0
  let readSequence = 0
  let controller = new AbortController()
  let lastRuns: WorkflowRun[] = []
  let pending: { signature: string; payload: ResumeFormInput } | null = null

  function reset() {
    generation++
    readSequence++
    controller.abort()
    controller = new AbortController()
    conversationId = ''
    lastRuns = []
    pending = null
    draft.value = null
    formRun.value = null
    loading.value = false
    submitting.value = false
    error.value = ''
    notice.value = ''
  }
  const current = (version: number) => generation === version && !controller.signal.aborted
  function report(cause: unknown, version: number) {
    if (!current(version)) return
    if (cause instanceof ChatRequestError && cause.status === 401) {
      options.onUnauthorized()
      return
    }
    const fieldMessage = cause instanceof ChatRequestError && formErrorMessages.get(cause.code ?? '')
    if (fieldMessage) {
      error.value = fieldMessage
      return
    }
    error.value =
      cause instanceof ChatRequestError && cause.status === 409
        ? '表单版本、运行状态或请求内容已变化，请核对刷新后的草稿，再明确操作。'
        : cause instanceof ChatRequestError && [400, 422].includes(cause.status)
          ? '填写内容未通过校验，请检查联系方式、拍场标识和必填项。'
          : '表单请求未完成。保存可能已经生效，请保留原内容重试，或刷新核对状态。'
  }
  async function load(id: string, runs: WorkflowRun[]) {
    if (id !== conversationId) {
      reset()
      conversationId = id
    }
    const version = generation
    const read = ++readSequence
    const signal = controller.signal
    lastRuns = runs
    loading.value = true
    // 插问结束后优先恢复未完成的预约
    const candidates = runs
      .filter(run => run.formDraftId !== null)
      .sort((a, b) => Number(b.status === 'waiting_input') - Number(a.status === 'waiting_input'))
    if (formRun.value && !candidates.some(run => run.id === formRun.value?.id)) candidates.push(formRun.value)
    try {
      for (const candidate of candidates) {
        if (!current(version) || read !== readSequence) return
        try {
          const response = await chatApi.draft(candidate.id, signal)
          if (!current(version) || read !== readSequence) return
          if (response.data.conversationId !== id || response.data.runId !== candidate.id)
            throw new Error('Mismatched form')
          draft.value = response.data
          formRun.value = candidate
          error.value = ''
          notice.value = ''
          if (
            pending &&
            (pending.payload.expectedVersion !== response.data.version ||
              pending.payload.interruptId !== candidate.interruptId)
          )
            pending = null
          return
        } catch (cause) {
          if (cause instanceof ChatRequestError && cause.status === 404) continue
          throw cause
        }
      }
      if (current(version) && read === readSequence) {
        draft.value = null
        formRun.value = null
      }
    } catch (cause) {
      if (read === readSequence) report(cause, version)
    } finally {
      if (current(version) && read === readSequence) loading.value = false
    }
  }
  async function refresh() {
    const version = generation
    if (!conversationId || !formRun.value) return
    try {
      const result = await chatApi.run(formRun.value.id, controller.signal)
      if (!current(version)) return
      await load(conversationId, [result.data, ...lastRuns.filter(run => run.id !== result.data.id)])
    } catch (cause) {
      report(cause, version)
    }
  }
  async function resume(
    action: { action: 'update'; text?: string; fields?: ConsultationPatch } | { action: 'confirm'; confirmed: true }
  ) {
    if (!editable.value || submitting.value || options.isBusy() || !draft.value || !formRun.value?.interruptId) return
    if (
      action.action === 'confirm' &&
      (draft.value.status !== 'ready' || draft.value.missing.length || draft.value.fields.consent !== true)
    )
      return
    const version = generation
    const id = formRun.value.id
    const conversation = conversationId
    const base = {
      ...action,
      interruptId: formRun.value.interruptId,
      expectedVersion: draft.value.version,
    }
    const signature = JSON.stringify(base)
    try {
      if (!pending || pending.signature !== signature) {
        pending = {
          signature,
          payload: resumeFormSchema.parse({ ...base, requestId: requestId() }),
        }
      }
    } catch {
      error.value = '请检查输入长度、联系方式和拍场标识，至少填写一项有效内容。'
      return
    }
    submitting.value = true
    readSequence++
    loading.value = false
    error.value = ''
    notice.value = ''
    const payload = pending.payload
    options.onAction?.()
    try {
      const response = await chatApi.resume(id, payload, controller.signal)
      if (!current(version)) return
      readSequence++
      loading.value = false
      pending = null
      formRun.value = response.data
      notice.value = action.action === 'confirm' ? '正在保存预约，请以回执为准。' : '已接收补充信息，正在更新草稿。'
      await options.onAccepted(conversation, response.data)
    } catch (cause) {
      if (!current(version)) return
      if (cause instanceof ChatRequestError && cause.status === 409) {
        pending = null
        await refresh()
      }
      report(cause, version)
    } finally {
      if (current(version)) submitting.value = false
    }
  }
  async function cancel() {
    if (!formRun.value || !editable.value || submitting.value || options.isBusy()) return
    const version = generation
    const id = formRun.value.id
    submitting.value = true
    error.value = ''
    options.onAction?.()
    try {
      const result = await chatApi.cancel(id, controller.signal)
      if (!current(version)) return
      formRun.value = result.data
      pending = null
      await options.onAccepted(conversationId, result.data)
    } catch (cause) {
      if (current(version)) {
        await refresh()
        report(cause, version)
      }
    } finally {
      if (current(version)) submitting.value = false
    }
  }
  return {
    draft,
    formRun,
    loading,
    submitting,
    error,
    notice,
    editable,
    load,
    reset,
    refresh,
    resume,
    cancel,
  }
}
