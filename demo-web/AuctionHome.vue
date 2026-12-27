<script setup>
import { nextTick, ref } from 'vue';
import ChatPanel from '../apps/web/src/components/ChatPanel/index.vue';
import ChatIcon from '../apps/web/src/components/ChatPanel/ChatIcon.vue';

const visible = ref(window.matchMedia('(width >= 64rem)').matches);
const panel = ref();
const launcher = ref();
const hint = ref('');
const services = [
  ['拍卖日程', '最近有哪些拍卖会？'],
  ['竞买指南', '第一次参拍需要准备哪些材料？'],
  ['预约咨询', '我想预约咨询'],
];
const examples = [
  ['专场咨询', '墨韵清赏专场在哪个厅？保证金是多少？'],
  ['拍品查询', '云山客的《溪山小景》画了什么？'],
  ['提货指南', '委托他人代领拍品需要哪些材料？'],
];
let previous = '';

async function ask(question) {
  visible.value = true;
  await nextTick();
  if (panel.value?.fillQuestion(question, previous)) {
    previous = question;
    hint.value = '';
  } else {
    hint.value = '请先处理对话框中的消息，再选择示例。';
  }
}

async function close() {
  visible.value = false;
  hint.value = '';
  previous = '';
  await nextTick();
  launcher.value?.focus({ preventScroll: true });
}
</script>

<template>
  <main class="auction-home">
    <header id="home" class="masthead frame">
      <a
        class="wordmark"
        href="https://www.cguardian.com/"
        target="_blank"
        rel="noopener noreferrer"
      >
        <img src="./assets/china-guardian.png" width="783" height="190" alt="中国嘉德官网" />
      </a>
      <nav aria-label="首页导航">
        <a href="#home" aria-current="page">首页</a>
        <button
          v-for="[label, question] in services"
          :key="label"
          type="button"
          @click="ask(question)"
        >
          {{ label }}
        </button>
      </nav>
      <span class="demo-label">智能客服演示</span>
    </header>
    <section class="landscape" aria-labelledby="feature">
      <img
        src="./assets/guardian-art-center.webp"
        width="3840"
        height="2560"
        alt=""
        fetchpriority="high"
      />
      <div class="frame caption">
        <h1 id="feature">嘉德艺术中心</h1>
        <p lang="en">Guardian Art Center</p>
      </div>
    </section>
    <section class="examples frame" aria-labelledby="questions">
      <header>
        <h2 id="questions">咨询示例</h2>
        <span role="status">{{ hint || '选择问题填入对话框' }}</span>
      </header>
      <button
        v-for="[topic, question] in examples"
        :key="topic"
        type="button"
        @click="ask(question)"
      >
        <span>{{ topic }}</span>
        {{ question }}
        <svg
          width="22"
          height="16"
          viewBox="0 0 22 16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path d="M1 8H20M14 2L20 8L14 14" />
        </svg>
      </button>
      <p>
        场次、拍品和预约仅供演示。参拍指南摘编自嘉德公开资料，具体要求以当场公告为准。请勿输入真实个人信息。
      </p>
    </section>
    <ChatPanel
      v-if="visible"
      ref="panel"
      notice="演示数据 · 不受理真实预约，请勿填写个人信息"
      @close="close"
    />
    <button
      v-else
      ref="launcher"
      class="open-chat"
      aria-label="智能客服"
      type="button"
      @click="visible = true"
    >
      <ChatIcon name="service" /><span>智能客服</span>
    </button>
  </main>
</template>
