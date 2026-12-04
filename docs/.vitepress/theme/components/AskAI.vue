<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import MarkdownIt from 'markdown-it'

// 问答接口地址，未配置时回落到同源 /api/chat
const API_URL = import.meta.env.VITE_RAG_API_URL || '/api/chat'

type Source = {
  title: string
  heading?: string
  url: string
}

type ChatMessage = {
  id: number
  role: 'user' | 'assistant'
  content: string
  sources: Source[]
  streaming: boolean
  error: string
}

// 后端 SSE 每行 data: 的事件结构
type SseEvent =
  | { type: 'delta'; text: string }
  | { type: 'sources'; sources: Source[] }
  | { type: 'done' }
  | { type: 'error'; message: string }

// 基础 Markdown 渲染：关闭原始 HTML 以防 XSS
const md = new MarkdownIt({ html: false, linkify: true, breaks: true })
// 链接统一新窗口打开，并阻止 opener 泄露
const renderLinkOpen = md.renderer.rules.link_open
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet('target', '_blank')
  tokens[idx].attrSet('rel', 'noopener noreferrer')
  return renderLinkOpen
    ? renderLinkOpen(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options)
}

const EXAMPLES = [
  'Vue3 的响应式原理是什么？',
  'WebGL 渲染管线有哪些阶段？',
  '如何实现单点登录？',
]

const open = ref(false)
const input = ref('')
const busy = ref(false)
const messages = ref<ChatMessage[]>([])
// 当前阶段：检索 / 回答，用于底部状态提示
const stage = ref<'idle' | 'searching' | 'answering'>('idle')
// 用户未手动上翻时，新内容自动滚动到底部
const stickToBottom = ref(true)

const triggerRef = ref<HTMLButtonElement>()
const inputRef = ref<HTMLTextAreaElement>()
const listRef = ref<HTMLElement>()

let nextId = 0

const statusText = computed(() => {
  if (stage.value === 'searching') return '正在检索…'
  if (stage.value === 'answering') return '正在回答…'
  return ''
})

function renderMarkdown(text: string) {
  return md.render(text)
}

function pushMessage(msg: Omit<ChatMessage, 'id'>) {
  messages.value.push({ id: nextId++, ...msg })
  // 取响应式代理对象，后续修改才会触发视图更新
  return messages.value[messages.value.length - 1]
}

function scrollToBottom(force = false) {
  nextTick(() => {
    const el = listRef.value
    if (el && (force || stickToBottom.value)) {
      el.scrollTop = el.scrollHeight
    }
  })
}

function handleScroll() {
  const el = listRef.value
  if (!el) return
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

function openPanel() {
  open.value = true
  stickToBottom.value = true
  nextTick(() => {
    inputRef.value?.focus()
    scrollToBottom(true)
  })
}

function closePanel() {
  if (!open.value) return
  open.value = false
  // 焦点回到触发按钮，便于键盘用户继续操作
  nextTick(() => triggerRef.value?.focus())
}

// 解析单行 SSE，返回 true 表示流已结束
function handleSseLine(rawLine: string, answer: ChatMessage): boolean {
  const line = rawLine.trim()
  if (!line.startsWith('data:')) return false

  let event: SseEvent
  try {
    event = JSON.parse(line.slice(5).trim()) as SseEvent
  } catch {
    return false
  }

  if (event.type === 'delta') {
    stage.value = 'answering'
    answer.content += event.text
    scrollToBottom()
    return false
  }
  if (event.type === 'sources') {
    answer.sources = event.sources
    return false
  }
  if (event.type === 'error') {
    answer.error = event.message
    return true
  }
  // done
  return true
}

async function readSse(body: ReadableStream<Uint8Array>, answer: ChatMessage) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  let result = await reader.read()
  while (!result.done) {
    buffer += decoder.decode(result.value, { stream: true })
    const lines = buffer.split('\n')
    // 最后一段可能是不完整的行，留到下一个分片再处理
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (handleSseLine(line, answer)) {
        await reader.cancel()
        return
      }
    }
    result = await reader.read()
  }
  handleSseLine(buffer, answer)
}

async function ask(question: string) {
  const text = question.trim()
  if (busy.value || !text) return

  busy.value = true
  stage.value = 'searching'
  stickToBottom.value = true
  input.value = ''
  pushMessage({ role: 'user', content: text, sources: [], streaming: false, error: '' })
  const answer = pushMessage({ role: 'assistant', content: '', sources: [], streaming: true, error: '' })
  scrollToBottom(true)

  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: text }),
    })
    if (!res.ok || !res.body) {
      answer.error = `请求失败（${res.status}），请稍后重试`
      return
    }
    await readSse(res.body, answer)
  } catch {
    answer.error = answer.error || '网络连接失败，请稍后重试'
  } finally {
    answer.streaming = false
    stage.value = 'idle'
    busy.value = false
    scrollToBottom()
  }
}

// 重试：删除失败的回答及其对应问题，重新提问
function retry(assistant: ChatMessage) {
  const idx = messages.value.findIndex(m => m.id === assistant.id)
  const question = messages.value[idx - 1]?.content
  if (idx < 1 || !question || busy.value) return
  messages.value.splice(idx - 1, 2)
  ask(question)
}

function handleKeydown(e: KeyboardEvent) {
  // 输入法组合中按 Enter 不发送
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    ask(input.value)
  }
}
</script>

<template>
  <div class="ask-ai">
    <button
      ref="triggerRef"
      v-show="!open"
      type="button"
      class="ask-ai-trigger"
      aria-haspopup="dialog"
      :aria-expanded="open"
      @click="openPanel"
    >
      <svg class="ask-ai-trigger-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path
          fill="currentColor"
          d="M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"
        />
      </svg>
      <span>问问 AI</span>
    </button>

    <Transition name="ask-ai-panel">
      <section
        v-if="open"
        class="ask-ai-panel"
        role="dialog"
        aria-label="问问 AI"
        @keydown.esc="closePanel"
      >
        <header class="ask-ai-header">
          <div class="ask-ai-heading">
            <div class="ask-ai-title">问问 AI</div>
            <div class="ask-ai-subtitle">基于站内文章回答，可能不准确</div>
          </div>
          <button type="button" class="ask-ai-icon-btn" aria-label="关闭" @click="closePanel">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                d="M6 6l12 12M18 6L6 18"
              />
            </svg>
          </button>
        </header>

        <div ref="listRef" class="ask-ai-body" @scroll="handleScroll">
          <div v-if="messages.length === 0" class="ask-ai-empty">
            <p class="ask-ai-hint">可以问我站内文章里的知识点，例如：</p>
            <div class="ask-ai-examples">
              <button
                v-for="q in EXAMPLES"
                :key="q"
                type="button"
                class="ask-ai-example"
                @click="ask(q)"
              >
                {{ q }}
              </button>
            </div>
          </div>

          <div
            v-for="msg in messages"
            :key="msg.id"
            class="ask-ai-msg"
            :class="msg.role === 'user' ? 'is-user' : 'is-assistant'"
          >
            <div v-if="msg.role === 'user'" class="ask-ai-bubble">{{ msg.content }}</div>

            <div v-else class="ask-ai-bubble">
              <div
                v-if="msg.content"
                class="ask-ai-markdown"
                v-html="renderMarkdown(msg.content)"
              />
              <span v-if="msg.streaming && msg.content" class="ask-ai-cursor" aria-hidden="true" />

              <p v-if="msg.error" class="ask-ai-error" role="alert">
                <span>{{ msg.error }}</span>
                <button
                  v-if="!busy"
                  type="button"
                  class="ask-ai-retry"
                  @click="retry(msg)"
                >
                  重试
                </button>
              </p>

              <div v-if="!msg.streaming && msg.sources.length" class="ask-ai-sources">
                <div class="ask-ai-sources-title">参考来源</div>
                <ul>
                  <li v-for="(s, i) in msg.sources" :key="`${s.url}-${i}`">
                    <a :href="s.url" target="_blank" rel="noopener noreferrer">
                      {{ s.heading ? `${s.title} · ${s.heading}` : s.title }}
                    </a>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </div>

        <footer class="ask-ai-footer">
          <p v-if="busy" class="ask-ai-status" role="status">{{ statusText }}</p>
          <div class="ask-ai-form">
            <textarea
              ref="inputRef"
              v-model="input"
              class="ask-ai-input"
              rows="1"
              placeholder="输入你的问题，Enter 发送"
              aria-label="输入问题"
              @keydown="handleKeydown"
            />
            <button
              type="button"
              class="ask-ai-send"
              aria-label="发送"
              :disabled="busy || !input.trim()"
              @click="ask(input)"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path fill="currentColor" d="M3 11.5l17-8-7.5 17-2-7.5L3 11.5z" />
              </svg>
            </button>
          </div>
        </footer>
      </section>
    </Transition>
  </div>
</template>

<style scoped>
/* 浮动按钮：实心品牌色，深色模式下用 brand-3 保证白字对比度 */
.ask-ai-trigger {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 40;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 44px;
  padding: 0 18px 0 14px;
  border: 0;
  border-radius: 999px;
  background: var(--vp-c-brand-3);
  color: #fff;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 6px 16px -4px rgba(0, 0, 0, 0.25);
  transition:
    transform 0.2s ease,
    box-shadow 0.2s ease;
}

.ask-ai-trigger:hover {
  transform: translateY(-2px);
  box-shadow: 0 12px 24px -6px rgba(0, 0, 0, 0.3);
}

.ask-ai-trigger:focus-visible,
.ask-ai-icon-btn:focus-visible,
.ask-ai-example:focus-visible,
.ask-ai-send:focus-visible,
.ask-ai-retry:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}

/* 面板：桌面端右下角浮层，移动端底部抽屉 */
.ask-ai-panel {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 40;
  display: flex;
  flex-direction: column;
  width: min(600px, calc(100vw - 48px));
  height: min(82vh, 780px);
  overflow: hidden;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  box-shadow: 0 20px 48px -12px rgba(0, 0, 0, 0.25);
  color: var(--vp-c-text-1);
}

.ask-ai-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 14px 12px 16px;
  border-bottom: 1px solid var(--vp-c-divider);
}

.ask-ai-title {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.4;
}

.ask-ai-subtitle {
  margin-top: 2px;
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.ask-ai-icon-btn {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition:
    background-color 0.2s,
    color 0.2s;
}

.ask-ai-icon-btn:hover {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.ask-ai-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.ask-ai-empty {
  padding-top: 8px;
}

.ask-ai-hint {
  margin: 0 0 12px;
  font-size: 14px;
  color: var(--vp-c-text-2);
}

.ask-ai-examples {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ask-ai-example {
  padding: 10px 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font: inherit;
  font-size: 14px;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.2s,
    color 0.2s;
}

.ask-ai-example:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.ask-ai-msg {
  display: flex;
}

.ask-ai-msg.is-user {
  justify-content: flex-end;
}

.ask-ai-msg.is-assistant {
  justify-content: flex-start;
}

.ask-ai-bubble {
  max-width: 78%;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 15px;
  line-height: 1.7;
  word-break: break-word;
}

.is-user .ask-ai-bubble {
  background: var(--vp-c-brand-3);
  color: #fff;
  white-space: pre-wrap;
  border-radius: 8px 8px 2px 8px;
}

.is-assistant .ask-ai-bubble {
  max-width: 100%;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  border-radius: 8px 8px 8px 2px;
}

/* 回答里的 Markdown 元素（v-html 内容需要 :deep） */
.ask-ai-markdown :deep(p) {
  margin: 0 0 8px;
}

.ask-ai-markdown :deep(p:last-child) {
  margin-bottom: 0;
}

.ask-ai-markdown :deep(ul),
.ask-ai-markdown :deep(ol) {
  margin: 0 0 8px;
  padding-left: 20px;
}

.ask-ai-markdown :deep(h1),
.ask-ai-markdown :deep(h2),
.ask-ai-markdown :deep(h3),
.ask-ai-markdown :deep(h4),
.ask-ai-markdown :deep(h5),
.ask-ai-markdown :deep(h6) {
  margin: 10px 0 6px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
}

.ask-ai-markdown :deep(a) {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.ask-ai-markdown :deep(strong) {
  font-weight: 600;
}

.ask-ai-markdown :deep(blockquote) {
  margin: 0 0 8px;
  padding-left: 10px;
  border-left: 3px solid var(--vp-c-divider);
  color: var(--vp-c-text-2);
}

.ask-ai-markdown :deep(code) {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--vp-c-default-soft);
  font-family: var(--vp-font-family-mono);
  font-size: 0.9em;
}

.ask-ai-markdown :deep(pre) {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--vp-c-bg-alt);
  overflow-x: auto;
}

.ask-ai-markdown :deep(pre code) {
  padding: 0;
  background: none;
  font-size: 12px;
  white-space: pre;
}

/* 流式打字光标 */
.ask-ai-cursor {
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 2px;
  vertical-align: text-bottom;
  background: var(--vp-c-brand-1);
  animation: ask-ai-blink 1s steps(2, start) infinite;
}

@keyframes ask-ai-blink {
  to {
    visibility: hidden;
  }
}

.ask-ai-error {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--vp-c-danger-1);
}

.ask-ai-retry {
  padding: 0;
  border: 0;
  background: none;
  color: var(--vp-c-danger-1);
  font: inherit;
  font-size: 13px;
  text-decoration: underline;
  cursor: pointer;
}

.ask-ai-sources {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--vp-c-divider);
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.ask-ai-sources-title {
  margin-bottom: 4px;
}

.ask-ai-sources ul {
  margin: 0;
  padding: 0;
  list-style: none;
}

.ask-ai-sources li {
  min-width: 0;
}

.ask-ai-sources a {
  display: block;
  overflow: hidden;
  padding: 2px 0;
  color: var(--vp-c-brand-1);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ask-ai-sources a:hover {
  text-decoration: underline;
}

.ask-ai-footer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--vp-c-divider);
}

.ask-ai-status {
  margin: 0 4px;
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.ask-ai-form {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}

.ask-ai-input {
  flex: 1;
  min-width: 0;
  min-height: 40px;
  max-height: 120px;
  padding: 9px 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font: inherit;
  font-size: 14px;
  line-height: 1.5;
  resize: none;
  box-sizing: border-box;
  outline: none;
  transition:
    border-color 0.2s,
    box-shadow 0.2s;
}

.ask-ai-input:focus {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 0 0 3px var(--vp-c-brand-soft);
}

.ask-ai-send {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border: 0;
  border-radius: 8px;
  background: var(--vp-c-brand-3);
  color: #fff;
  cursor: pointer;
  transition: opacity 0.2s;
}

.ask-ai-send:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 面板进出场动画 */
.ask-ai-panel-enter-active,
.ask-ai-panel-leave-active {
  transition:
    opacity 0.2s ease,
    transform 0.25s ease;
}

.ask-ai-panel-enter-from,
.ask-ai-panel-leave-to {
  opacity: 0;
  transform: translateY(12px) scale(0.98);
}

/* 移动端：底部抽屉 */
@media (max-width: 640px) {
  .ask-ai-trigger {
    right: 16px;
    bottom: 16px;
  }

  .ask-ai-panel {
    left: 0;
    right: 0;
    bottom: 0;
    width: 100%;
    height: 92vh;
    border-radius: 16px 16px 0 0;
    border-bottom: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ask-ai-trigger,
  .ask-ai-trigger:hover {
    transform: none;
    transition: none;
  }

  .ask-ai-cursor {
    animation: none;
  }

  .ask-ai-panel-enter-active,
  .ask-ai-panel-leave-active {
    transition: none;
  }
}
</style>
