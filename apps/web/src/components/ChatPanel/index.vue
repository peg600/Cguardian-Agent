<script lang="ts" setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useChat } from '../../composables/useChat'
import ChatIcon from './ChatIcon.vue'
import ConsultationForm from './ConsultationForm.vue'
import ClarificationCard from './ClarificationCard.vue'
import AnswerContent from './AnswerContent.vue'

defineOptions({ name: 'ChatPanel' })
withDefaults(defineProps<{ title?: string; notice?: string }>(), { title: '智能客服', notice: '' })
const emit = defineEmits<{ close: [] }>()
const panel = ref<HTMLDialogElement>()
const feed = ref<HTMLDivElement>()
const editor = ref<HTMLTextAreaElement>()
const now = new Date().toLocaleTimeString('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})
const shortcuts = [
  { label: '拍卖日程', icon: 'calendar', question: '最近有哪些拍卖会？' },
  { label: '竞买指南', icon: 'guide', question: '第一次参拍需要准备哪些材料？' },
  { label: '预约咨询', icon: 'service', question: '我想预约咨询' },
] as const

const {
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
  loadClarifications,
  choose,
  updateDraft,
  sendMessage,
  refreshMessages,
  workflow,
  consultation,
} = useChat()
const {
  run: activeRun,
  partialAnswer,
  waitingPreviews,
  responseWaitExpired,
  cancelling,
  canRetryQuestion,
  error: workflowError,
  connection,
  active,
  busy,
  busyForChanges,
  reconnect,
  cancelRun,
  retryQuestion,
  parkedForm,
  retryForm,
  cancelParkedForm,
} = workflow
const {
  draft: formDraft,
  editable: formEditable,
  loading: formLoading,
  submitting: formSubmitting,
  error: formError,
  notice: formNotice,
  resume: resumeForm,
  cancel: cancelForm,
  refresh: refreshForm,
} = consultation
const inputHint = computed(() => {
  if (!formEditable.value || !formDraft.value) return '请输入您的问题…'
  const { missing } = formDraft.value
  if (missing.includes('auctionSessionId')) return '输入专场名称，或继续提问…'
  if (missing.includes('question')) return '说说您想咨询的内容…'
  if (missing.includes('name')) return '输入称呼或昵称…'
  if (missing.includes('contact')) return '请输入 guest@example.com'
  return '直接说明修改内容，如“称呼改为王女士”'
})
const writing = computed(
  () => expired.value || sending.value || formSubmitting.value || !!choosing.value || cancelling.value
)
const canSend = computed(() => !writing.value && !busy.value)
const blocked = computed(() => writing.value || busyForChanges.value)
// 同一任务的澄清选项只挂在最后一条回答下
const choicesByMessage = computed(() => {
  const responses = new Map<string, string>()
  const groups = new Map<string, typeof clarifications.value>()
  for (const message of messages.value)
    if (message.role === 'assistant' && message.runId) responses.set(message.runId, message.id)
  for (const item of clarifications.value) {
    const target = responses.get(item.runId)
    if (target) groups.set(target, [...(groups.get(target) ?? []), item])
  }
  return groups
})
// 插问期间，预约进度仍归原来的消息
const promptUpdates = computed(() => {
  const byMessage = new Map<string, string>()
  for (const [id, text] of Object.entries(waitingPreviews.value)) {
    const prompt = messages.value.findLast(m => m.runId === id && m.role === 'assistant')
    if (prompt && text.includes(prompt.content)) byMessage.set(prompt.id, text)
  }
  return byMessage
})
const visiblePartialAnswer = computed(() => {
  if (!partialAnswer.value.trim()) return ''
  if (existingFinal.value) return ''
  if ([...promptUpdates.value.values()].includes(partialAnswer.value)) return ''
  const lastUserSequence = messages.value.findLast(message => message.role === 'user')?.sequence
  return messages.value.some(
    message =>
      message.role === 'assistant' &&
      message.runId === activeRun.value?.id &&
      message.sequence > (lastUserSequence ?? 0) &&
      message.content === partialAnswer.value
  )
    ? ''
    : partialAnswer.value
})

const existingFinal = computed(() => messages.value.find(m => m.isFinalAnswer && m.runId === activeRun.value?.id))
function displayedAnswer(message: (typeof messages.value)[number]) {
  const progress = partialAnswer.value
  if (message.id === existingFinal.value?.id && progress && !message.content.startsWith(progress)) return progress
  return promptUpdates.value.get(message.id) ?? message.content
}

function scrollToEnd() {
  const el = feed.value
  if (el) el.scrollTop = el.scrollHeight
}
let following = true
function onScroll() {
  const el = feed.value
  if (el) following = el.scrollHeight - el.clientHeight - el.scrollTop < 40
}
watch(
  [messages, partialAnswer, formDraft, clarifications, sendError, workflowError, formError, refreshError, activeRun],
  () => {
    if (following) scrollToEnd()
  },
  { flush: 'post' }
)

async function send(question?: string) {
  if (!canSend.value) return
  if (question) {
    if (draft.value.trim()) return
    updateDraft(question)
  }
  if (!draft.value.trim()) return
  following = true
  await sendMessage()
  await nextTick()
  if (following) scrollToEnd()
  editor.value?.focus({ preventScroll: true })
}
function enter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void send()
}
function onInput(event: Event) {
  updateDraft((event.target as HTMLTextAreaElement).value)
}
// 宿主可预填问题，保留访客编辑过的草稿，发送仍由访客确认。
function fillQuestion(question: string, previous = '') {
  if (!canSend.value || !question.trim() || question.length > 4000) return false
  editor.value?.focus({ preventScroll: true })
  if (draft.value.trim() && draft.value !== previous) return false
  updateDraft(question)
  return true
}
defineExpose({ fillQuestion })
function confirmCancel() {
  if (window.confirm('确定取消保留的预约草稿吗？')) void cancelParkedForm()
}

let narrow: MediaQueryList
// 部分移动端弹出键盘时只改变 visualViewport
function fitViewport() {
  const viewport = window.visualViewport
  const dialog = panel.value
  if (!dialog || !viewport) return
  if (narrow.matches && viewport.scale === 1) {
    dialog.style.setProperty('--chat-top', viewport.offsetTop + 'px')
    dialog.style.setProperty('--chat-height', viewport.height + 'px')
  } else {
    dialog.style.removeProperty('--chat-top')
    dialog.style.removeProperty('--chat-height')
  }
}
function position() {
  const dialog = panel.value
  if (!dialog) return
  const focused = dialog.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null
  dialog.close()
  fitViewport()
  if (narrow.matches) dialog.showModal()
  else dialog.show()
  focused?.focus({ preventScroll: true })
}
function outside(event: MouseEvent) {
  if (!narrow.matches || event.target !== panel.value) return
  const box = panel.value.getBoundingClientRect()
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)
    emit('close')
}
onMounted(() => {
  narrow = window.matchMedia('(width < 64rem)')
  position()
  narrow.addEventListener('change', position)
  window.visualViewport?.addEventListener('resize', fitViewport)
  window.visualViewport?.addEventListener('scroll', fitViewport)
  if (!narrow.matches) editor.value?.focus({ preventScroll: true })
})
onBeforeUnmount(() => {
  narrow?.removeEventListener('change', position)
  window.visualViewport?.removeEventListener('resize', fitViewport)
  window.visualViewport?.removeEventListener('scroll', fitViewport)
  panel.value?.close()
})
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="panel"
      class="chat-panel"
      :aria-label="title"
      @cancel.prevent="emit('close')"
      @keydown.esc.stop.prevent="emit('close')"
      @click="outside">
      <header class="heading">
        <svg class="waves" viewBox="0 0 200 78" fill="none" stroke="currentColor" stroke-width=".65" aria-hidden="true">
          <path
            v-for="n in 16"
            :key="n"
            :d="`M-5 ${87 + n * 3} C70 ${96 - n * 2} 88 ${5 + n * 3} 141 ${33 + n * 3} S188 ${65 - n * 5} 218 ${17 - n * 4}`" />
        </svg>
        <span class="badge"><ChatIcon name="service" /></span>
        <h2>{{ title }}</h2>
        <button class="close" type="button" :aria-label="'关闭' + title" @click="emit('close')">
          <ChatIcon name="close" />
        </button>
      </header>
      <div v-if="notice" class="panel-notice">{{ notice }}</div>
      <div ref="feed" class="messages" role="log" aria-label="当前对话" @scroll="onScroll">
        <div class="time">{{ now }}</div>
        <div class="row">
          <span class="avatar"><ChatIcon name="service" /></span>
          <div class="bubble">您好，我是{{ title }}。<br />请问有什么可以帮您？</div>
        </div>
        <div v-for="message in messages" :key="message.id" class="row" :class="{ mine: message.role === 'user' }">
          <span v-if="message.role !== 'user'" class="avatar"><ChatIcon name="service" /></span>
          <div class="bubble">
            <AnswerContent
              v-if="message.role === 'assistant'"
              :content="displayedAnswer(message)"
              :sources="message.sources" />
            <span v-else class="plain">{{ message.content }}</span>
            <ClarificationCard
              v-for="item in choicesByMessage.get(message.id)"
              :key="item.runId + '-' + item.taskId + '-' + item.version"
              :item="item"
              :has-form="!!formDraft && formEditable"
              :disabled="blocked || !!clarificationError"
              :pending="choosing"
              @choose="choose" />
          </div>
        </div>
        <div v-if="visiblePartialAnswer" class="row">
          <span class="avatar"><ChatIcon name="service" /></span>
          <div class="bubble"><AnswerContent :content="visiblePartialAnswer" /></div>
        </div>
        <p v-if="active || sending || connection === 'reconnecting'" class="status" role="status">
          {{
            connection === 'reconnecting'
              ? '连接中断，正在重连…'
              : responseWaitExpired
                ? '仍在等待回复…'
                : sending
                  ? '正在发送…'
                  : '正在回答…'
          }}
          <button v-if="active" type="button" :disabled="cancelling" @click="cancelRun">停止回答</button>
        </p>
        <p v-if="activeRun?.status === 'failed' || canRetryQuestion" class="status">
          {{ activeRun?.errorMessage || '本次回答未完成。' }}
          <template v-if="canRetryQuestion">
            <button
              v-if="!activeRun?.retryableTasks?.length"
              type="button"
              :disabled="blocked"
              @click="retryQuestion()">
              重新回答
            </button>
            <button
              v-for="task in activeRun?.retryableTasks"
              v-else
              :key="task.taskId"
              type="button"
              :disabled="blocked"
              @click="retryQuestion(task.taskId)">
              重试「{{ task.question }}」
            </button>
          </template>
        </p>
        <p v-if="choiceError || clarificationError" class="status" role="alert">
          {{ clarificationError || choiceError }}
          <button v-if="clarificationError" type="button" @click="loadClarifications">刷新选项</button>
        </p>
        <p v-if="parkedForm" class="status">
          预约处理暂时中断。
          <button type="button" :disabled="blocked" @click="retryForm">重试预约</button>
          <button type="button" :disabled="blocked" @click="confirmCancel">取消草稿</button>
        </p>
        <ConsultationForm
          v-if="formDraft"
          :key="formDraft.id"
          :draft="formDraft"
          :editable="formEditable"
          :busy="blocked || formLoading"
          :submitting="formSubmitting"
          :error="formError"
          :notice="formNotice"
          @update="resumeForm"
          @confirm="resumeForm"
          @modify="editor?.focus()"
          @cancel="cancelForm"
          @refresh="refreshForm" />
        <p v-if="workflowError || (!formDraft && formError)" class="status" role="alert">
          {{ workflowError || formError }}
          <button type="button" @click="reconnect">重新连接</button>
        </p>
        <p v-if="refreshError" class="status" role="alert">
          {{ refreshError }}<button type="button" @click="refreshMessages()">重新读取</button>
        </p>
      </div>
      <footer class="composer">
        <p v-if="expired" role="alert">咨询凭证已失效，请关闭后重新打开。</p>
        <template v-else>
          <p v-if="sendError" role="alert">{{ sendError }}</p>
          <div class="quick">
            <button
              v-for="item in shortcuts"
              :key="item.label"
              type="button"
              :disabled="!canSend || !!draft.trim()"
              @click="send(item.question)">
              <ChatIcon :name="item.icon" />{{ item.label }}
            </button>
          </div>
          <form @submit.prevent="send()">
            <textarea
              ref="editor"
              rows="1"
              maxlength="4000"
              aria-label="输入问题"
              :value="draft"
              :disabled="sending"
              :placeholder="inputHint"
              @input="onInput"
              @keydown.enter="enter" />
            <button class="send" type="submit" aria-label="发送" :disabled="!canSend || !draft.trim()">
              <ChatIcon name="send" />
            </button>
          </form>
        </template>
      </footer>
    </dialog>
  </Teleport>
</template>

<style scoped src="./chat-panel.css"></style>
