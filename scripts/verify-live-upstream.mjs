/**
 * 端到端 LIVE 验证：驱动**插件自己的** OpencodeGoAdapter 走真实的
 * OpenCode Go 网关（`https://opencode.ai/inference/go/v1`），而不是手写 fetch。
 *
 * 覆盖：真实模型目录 → 真实流式推理（文本 + usage + finish）→ 真实工具调用
 * → 真实工具结果回传第二轮。每一步都用网关的真实响应做断言。
 *
 * 只输出判定、事件计数与请求体形状摘要；不打印凭据、不保存会话正文。
 *
 *   OPENCODE_GO_API_KEY=oc_sk_... node --import tsx scripts/verify-live-upstream.mjs
 *   VERIFY_MODEL=deepseek-v4.1-flash VERIFY_TRANSPORT=websocket node --import tsx scripts/verify-live-upstream.mjs
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { OpencodeGoAdapter } from '../src/host/llm/adapter.ts'
import { DEFAULT_CONFIG } from '../src/host/config.ts'
import { DEFAULT_BASE_URL } from '../src/shared/contracts.ts'
import { MessageId } from '@deepseek-ai/dsh-llm'

const KEY = process.env.OPENCODE_GO_API_KEY
if (!KEY) throw new Error('OPENCODE_GO_API_KEY is not set')
const MODEL = process.env.VERIFY_MODEL || 'deepseek-v4.1-flash'
const TRANSPORT = process.env.VERIFY_TRANSPORT || 'http'
const BASE = process.env.VERIFY_BASE_URL || DEFAULT_BASE_URL

const config = {
  ...DEFAULT_CONFIG,
  enabled: true,
  transport: TRANSPORT,
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  accounts: [{ id: 'live', name: 'Live', apiKeyEnv: 'OPENCODE_GO_API_KEY' }],
  baseURL: BASE,
  proxyURL: '',
}

const adapter = new OpencodeGoAdapter({
  config: () => config,
  resolveApiKey: async () => KEY,
  onCatalogWarning: warning => console.warn(`  [目录告警] ${warning}`),
  onFallback: detail => console.warn(`  [回退] ${detail.url} · ${String(detail.error)}`),
})

const results = []
async function step(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, passed: true })
    console.log(`  通过  ${name}`)
    if (detail) console.log(`        ${detail}`)
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
    results.push({ name, passed: false, detail: message })
    console.log(`  失败  ${name}`)
    console.log(`        ${message}`)
  }
}

const collect = async (stream) => { const out = []; for await (const chunk of stream) out.push(chunk); return out }
const textOf = (chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
const toolCallsOf = (chunks) => chunks.filter((c) => c.type === 'tool-call-delta')
const lastFinish = (chunks) => chunks.filter((c) => c.type === 'finish').at(-1)
const usageOf = (chunks) => chunks.filter((c) => c.type === 'usage').at(-1)

const mid = () => MessageId(randomUUID())
const user = (text) => ({ id: mid(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

console.log(`\n===== OpenCode Go 端到端 LIVE 验证 · ${MODEL} · transport=${TRANSPORT} · ${BASE} =====\n`)

await step('1 · 真实模型目录：网关 /models 返回可用模型', async () => {
  const models = await adapter.listModels('dsh-opencode-go')
  assert.ok(models.length > 0, '模型目录为空')
  const hit = models.find((m) => m.id === MODEL)
  assert.ok(hit, `目录里没有 ${MODEL}（共 ${models.length} 个）`)
  return `目录 ${models.length} 个模型 · 命中 ${MODEL}（${hit.name}）`
})

await step('2 · 真实流式推理：文本 + usage + finish', async () => {
  const chunks = await collect(adapter.stream({
    provider: 'dsh-opencode-go', model: MODEL, maxTokens: 64,
    messages: [user('Reply exactly OK.')],
  }))
  const text = textOf(chunks)
  assert.ok(text.length > 0, '没有文本增量')
  const usage = usageOf(chunks)
  assert.ok(usage, '没有 usage 事件')
  assert.ok((usage.usage.inputTokens ?? 0) > 0, 'inputTokens 为 0')
  const finish = lastFinish(chunks)
  assert.ok(finish, '没有 finish 事件')
  return `回答「${text.slice(0, 40)}」· in=${usage.usage.inputTokens} out=${usage.usage.outputTokens} finish=${finish.reason.kind} 块数=${chunks.filter((c) => c.type === 'block-end').length}`
})

await step('3 · 真实工具调用：模型发起 tool call', async () => {
  const chunks = await collect(adapter.stream({
    provider: 'dsh-opencode-go', model: MODEL, maxTokens: 256,
    system: 'You must call read_file. Do not answer in text.',
    tools: [{ name: 'read_file', description: 'Read a file from disk.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    messages: [user('Read /etc/hosts with read_file.')],
  }))
  const calls = toolCallsOf(chunks)
  assert.ok(calls.length > 0, '没有 tool-call 事件')
  const args = calls.map((c) => c.argumentsDelta).join('')
  assert.match(args, /path/, `工具参数里没有 path：${args.slice(0, 80)}`)
  return `工具 ${calls[0].name} 参数 ${args.slice(0, 60)}`
})

await step('4 · 真实工具结果回传：第二轮继续生成', async () => {
  const first = await collect(adapter.stream({
    provider: 'dsh-opencode-go', model: MODEL, maxTokens: 256,
    tools: [{ name: 'read_file', description: 'Read a file from disk.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    messages: [user('Read /etc/hosts with read_file, then say done.')],
  }))
  const calls = toolCallsOf(first)
  assert.ok(calls.length > 0, '第一轮没有工具调用')
  const call = calls[0]
  const args = calls.map((c) => c.argumentsDelta).join('')
  const second = await collect(adapter.stream({
    provider: 'dsh-opencode-go', model: MODEL, maxTokens: 128,
    tools: [{ name: 'read_file', description: 'Read a file from disk.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
    messages: [
      user('Read /etc/hosts with read_file, then say done.'),
      {
        id: mid(), role: 'assistant',
        content: [{ type: 'tool-call', id: call.id, name: call.name ?? 'read_file', arguments: args }],
        source: { kind: 'model', provider: 'dsh-opencode-go', model: MODEL },
      },
      {
        id: mid(), role: 'tool',
        content: [{ type: 'text', text: '127.0.0.1 localhost' }],
        source: { kind: 'tool', callId: call.id },
        toolCallId: call.id,
      },
    ],
  }))
  const text = textOf(second)
  const finish = lastFinish(second)
  assert.ok(finish, '第二轮没有 finish')
  return `第二轮回答「${text.slice(0, 40)}」· finish=${finish.reason.kind}`
})

await adapter.dispose()

const failed = results.filter((r) => !r.passed)
console.log(`\n===== ${results.length - failed.length} / ${results.length} 通过 =====`)
if (failed.length > 0) {
  console.log('失败项：')
  for (const f of failed) console.log(`  · ${f.name} — ${f.detail}`)
  process.exitCode = 1
}
