<script lang="ts" setup>
defineProps<{
  name: 'service' | 'close' | 'send' | 'calendar' | 'guide' | 'document' | 'chevron'
}>()
</script>

<template>
  <svg
    aria-hidden="true"
    focusable="false"
    :viewBox="name === 'service' ? '0 0 32 32' : '0 0 24 24'"
    width="1em"
    height="1em"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round">
    <g v-if="name === 'service'">
      <path
        d="M26 14v-1a10 10 0 0 0-20 0v1M6 13h2a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H7c-2.4 0-4-1.8-4-4.5S4.5 13 6 13Zm20 0h-2a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h1c2.4 0 4-1.8 4-4.5S27.5 13 26 13ZM26 22c0 3.5-3 5-8 5M13 17q3 4 6 0" />
      <rect x="13" y="25.5" width="5" height="3" rx="1.5" fill="currentColor" stroke="none" />
    </g>
    <path v-else-if="name === 'close'" d="M5 5l14 14M5 19 19 5" />
    <path v-else-if="name === 'send'" d="M12 20V4m-7 7 7-7 7 7" stroke-width="2.1" />
    <g v-else-if="name === 'calendar'">
      <rect x="3" y="5" width="18" height="16" rx="2.5" />
      <path d="M7 3v4m10-4v4M3 10h18M8 14h2m4 0h2m-8 3h2" />
    </g>
    <path v-else-if="name === 'guide'" d="M12 6C9 4 6 4 2 5v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14" />
    <path
      v-else-if="name === 'document'"
      d="M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm8 0v6h5M9 13h6m-6 4h4" />
    <path v-else d="m9 5 7 7-7 7" />
  </svg>
</template>
