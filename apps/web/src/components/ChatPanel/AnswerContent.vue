<script lang="ts" setup>
import { computed } from 'vue'
import type { ConversationMessage } from '@auction/contracts'
import { splitAnswerLinks } from '../../composables/answerLinks'
import ChatIcon from './ChatIcon.vue'

const props = defineProps<{ content: string; sources?: ConversationMessage['sources'] }>()

const lines = computed(() =>
  props.content.split(/\r?\n/).map(line => {
    const marker = /^\s*(\d{1,2})(?:、|[.．]\s+)(.+)$/u.exec(line)
    return { number: marker?.[1], parts: splitAnswerLinks(marker?.[2] ?? line) }
  })
)
function sourceLink(value: string | null) {
  if (!value) return
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch {
    return undefined
  }
}
</script>

<template>
  <div v-for="(line, n) in lines" :key="n" class="line" :class="{ numbered: line.number }">
    <span v-if="line.number" class="number">{{ line.number }}</span>
    <span
      ><template v-for="(part, i) in line.parts" :key="i">
        <a v-if="part.kind === 'session'" :href="part.path" target="_blank" rel="noopener noreferrer">查看专场详情</a>
        <a v-else-if="part.kind === 'lot'" :href="part.href" target="_blank" rel="noopener noreferrer"
          >拍品详情（图录号 {{ part.itemCode }}）</a
        >
        <template v-else>{{ part.text }}</template>
      </template></span
    >
  </div>
  <details v-if="sources?.length" class="sources">
    <summary>
      <ChatIcon name="document" /><span>{{
        sources.length === 1 ? sources[0]?.title : '查看依据（' + sources.length + '）'
      }}</span
      ><ChatIcon name="chevron" />
    </summary>
    <div v-for="item in sources" :key="item.id" class="excerpt">
      <a v-if="sourceLink(item.url)" :href="sourceLink(item.url)" target="_blank" rel="noopener noreferrer">{{
        item.title
      }}</a>
      <strong v-else-if="sources.length > 1">{{ item.title }}</strong>
      <div>{{ item.excerpt }}</div>
    </div>
  </details>
</template>

<style scoped>
.line {
  white-space: pre-wrap;
  min-height: 0.6em;
  overflow-wrap: anywhere;
}
.line.numbered {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-block: 7px;
}
.number {
  display: grid;
  place-items: center;
  flex: none;
  width: 18px;
  height: 18px;
  margin-top: 4px;
  border-radius: 50%;
  color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 8%, white);
  font: 600 12px/1 sans-serif;
}
.sources {
  border-top: 1px solid #eeeae9;
  margin: 11px 0 -4px;
  padding-top: 9px;
  font-size: 14px;
}
summary {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  list-style: none;
  color: var(--color-primary);
}
summary::-webkit-details-marker {
  display: none;
}
summary svg {
  flex: none;
  font-size: 17px;
}
summary svg:last-child {
  margin-left: auto;
  color: #857e7a;
  font-size: 14px;
}
details[open] summary svg:last-child {
  transform: rotate(90deg);
}
.excerpt {
  margin: 8px 0;
  color: #646466;
  font-size: 13px;
  white-space: pre-wrap;
}
a {
  color: var(--color-primary);
  text-underline-offset: 3px;
}
</style>
