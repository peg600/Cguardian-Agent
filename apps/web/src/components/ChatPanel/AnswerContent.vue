<script lang="ts" setup>
import { computed } from 'vue'
import { visibleReferences, type ConversationMessage } from '@auction/contracts'
import { splitAnswerLinks } from '../../composables/answerLinks'
import ChatIcon from './ChatIcon.vue'

const props = defineProps<{ content: string; sources?: ConversationMessage['sources'] }>()

const lines = computed(() =>
  props.content
    .split(/\r?\n/)
    .filter(line => !/^\s*\/events\/[a-z0-9-]+\s*$/u.test(line))
    .map(line => {
      const marker = /^\s*(\d{1,2})(?:、|[.．]\s+)(.+)$/u.exec(line)
      const schedule = marker && /^(.+) · (进行中|即将开始|已结束)$/u.exec(marker[2] ?? '')
      return {
        number: marker?.[1],
        status: schedule?.[2],
        parts: splitAnswerLinks(schedule?.[1] ?? marker?.[2] ?? line),
      }
    })
)
const references = computed(() => {
  const groups = new Map<string, { key: string; title: string; url: string | null; quotes: string[] }>()
  for (const source of visibleReferences(props.content, props.sources ?? [])) {
    const key = JSON.stringify([source.documentId, source.version, source.url])
    const group = groups.get(key) ?? { key, title: source.title, url: source.url, quotes: [] as string[] }
    if (source.originalText) group.quotes.push(source.originalText)
    groups.set(key, group)
  }
  return [...groups.values()]
})
</script>

<template>
  <div v-for="(line, n) in lines" :key="n" class="line" :class="{ numbered: line.number }">
    <span v-if="line.number" class="number">{{ line.number }}</span>
    <span :class="{ listing: line.status }"
      ><template v-for="(part, i) in line.parts" :key="i">
        <a v-if="part.kind === 'session'" :href="part.path" target="_blank" rel="noopener noreferrer">查看专场详情</a>
        <span v-else-if="part.kind === 'lot'">图录号 {{ part.itemCode }}</span>
        <template v-else>{{ part.text }}</template>
      </template>
      <span v-if="line.status" class="status" :class="{ live: line.status === '进行中' }">{{ line.status }}</span>
    </span>
  </div>
  <section v-if="references.length" class="sources" aria-label="参考资料">
    <div class="source-label"><ChatIcon name="document" />参考资料</div>
    <div v-for="item in references" :key="item.key" class="reference">
      <a v-if="item.url" :href="item.url" target="_blank" rel="noopener noreferrer">{{ item.title }}</a>
      <span v-else>{{ item.title }}</span>
      <details v-if="item.quotes.length">
        <summary>查看原文<ChatIcon name="chevron" /></summary>
        <blockquote v-for="quote in item.quotes" :key="quote">{{ quote }}</blockquote>
      </details>
    </div>
  </section>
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
.listing {
  font-weight: 600;
}
.status {
  display: inline-block;
  margin-left: 6px;
  border-radius: 4px;
  padding: 0 6px;
  background: var(--chat-muted);
  color: var(--chat-secondary);
  font: 500 12px/1.7 sans-serif;
  vertical-align: 1px;
}
.status.live {
  color: var(--color-primary);
  background: var(--chat-tint);
}
.line.numbered:has(.listing) {
  margin-bottom: 1px;
}
.line.numbered:has(.listing) + .line,
.line.numbered:has(.listing) + .line + .line {
  padding-inline-start: 26px;
  color: var(--chat-secondary);
  font-size: 14px;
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
  background: var(--chat-tint);
  font: 600 12px/1 sans-serif;
}
.sources {
  border-top: 1px solid var(--chat-border);
  margin: 11px 0 -4px;
  padding-top: 9px;
  font-size: 14px;
}
.source-label,
summary {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--chat-secondary);
  font-size: 13px;
}
.source-label svg {
  font-size: 16px;
}
.reference {
  margin-top: 5px;
  overflow-wrap: anywhere;
}
summary {
  width: fit-content;
  cursor: pointer;
  list-style: none;
  padding-block: 3px;
}
summary::-webkit-details-marker {
  display: none;
}
details[open] summary svg {
  transform: rotate(90deg);
}
blockquote {
  margin: 4px 0 8px;
  border-left: 2px solid var(--chat-border);
  padding-left: 10px;
  color: var(--chat-secondary);
  font-size: 13px;
  white-space: pre-wrap;
}
a {
  color: var(--color-primary);
  text-underline-offset: 3px;
}
</style>
