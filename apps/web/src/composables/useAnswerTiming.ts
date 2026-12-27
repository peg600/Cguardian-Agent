import { shallowRef, watch, type Ref } from 'vue'
import { knowledgeUnavailableAnswer, type ConversationMessage } from '@auction/contracts'
import type { useWorkflow } from './useWorkflow'

type AnswerMetric = 'first_useful_answer' | 'response_wait_timeout' | 'no_evidence' | 'feedback'
type AnswerTiming = {
  started: number
  runId?: string
  sequence?: number
  frame?: number
  metric?: AnswerMetric
}

export function useAnswerTiming(messages: Ref<ConversationMessage[]>, workflow: ReturnType<typeof useWorkflow>) {
  const answerTiming = shallowRef<AnswerTiming>()
  function clearAnswerTiming(metric?: AnswerMetric) {
    const timing = answerTiming.value
    if (!timing) return
    if (timing.frame !== undefined) cancelAnimationFrame(timing.frame)
    answerTiming.value = undefined
    if (metric) performance.measure(`auction.chat.${metric}`, { start: timing.started })
  }

  watch(
    [answerTiming, messages, workflow.run, workflow.partialAnswer, workflow.answerKind, workflow.responseWaitExpired],
    ([timing, history, current, answer, kind, expired]) => {
      if (!timing?.runId || timing.runId !== current?.id) return
      if (current.status === 'waiting_input') {
        clearAnswerTiming()
        return
      }
      const stored = history.find(
        message =>
          message.role === 'assistant' &&
          message.runId === timing.runId &&
          message.sequence > (timing.sequence ?? Infinity) &&
          message.content.trim()
      )
      const visible = answer.trim() || stored?.content.trim()
      if (visible) {
        if (!kind && !stored?.sources.length && visible !== knowledgeUnavailableAnswer) {
          clearAnswerTiming()
          return
        }
        timing.metric =
          kind === 'feedback'
            ? 'feedback'
            : kind === 'no_evidence' || visible === knowledgeUnavailableAnswer
              ? 'no_evidence'
              : 'first_useful_answer'
        if (typeof requestAnimationFrame === 'undefined') clearAnswerTiming(timing.metric)
        else if (timing.frame === undefined)
          timing.frame = requestAnimationFrame(() => {
            delete timing.frame
            if (answerTiming.value === timing) clearAnswerTiming(timing.metric)
          })
      } else if (expired || current.errorCode === 'RUN_TIMEOUT') {
        clearAnswerTiming('response_wait_timeout')
      } else if (current.status === 'failed' || current.status === 'cancelled') {
        clearAnswerTiming()
      } else if (timing.frame !== undefined) {
        cancelAnimationFrame(timing.frame)
        delete timing.frame
      }
    },
    { flush: 'post' }
  )

  return { answerTiming, clearAnswerTiming }
}
