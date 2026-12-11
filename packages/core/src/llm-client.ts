import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { AgentKitError } from './errors.js'
import type { LlmResult, SessionMessage, ToolCall, ToolSchema } from './contracts.js'

const TRANSIENT_BACKOFF_BASE_MS = 1_000
const TRANSIENT_BACKOFF_MAX_MS = 60_000
const RATE_LIMIT_BACKOFF_BASE_MS = 60_000
const RATE_LIMIT_BACKOFF_MAX_MS = 15 * 60_000
const RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS = 2 * 60_000
const RATE_LIMIT_MAX_RETRIES = 2
const RATE_LIMIT_JITTER_MAX_MS = 10_000
const RETRY_AFTER_JITTER_MAX_MS = 250
const MAX_TRACE_RESPONSE_BYTES = 64 * 1024
const MAX_TRACE_RESPONSE_HEADER_BYTES = 8 * 1024
const MAX_TRACE_RESPONSE_DATA_BYTES = MAX_TRACE_RESPONSE_BYTES - MAX_TRACE_RESPONSE_HEADER_BYTES - 2 * 1024

interface UndiciRequestDiagnostic {
  headers?: unknown
  contentLength?: unknown
}

interface LlmRequestHeaderCapture {
  request?: UndiciRequestDiagnostic
  headers?: Record<string, string>
  resolveHeaders?: (headers: Record<string, string>) => void
}

// 只在当前 LLM fetch 的异步上下文中关联 Undici 诊断事件，不观察其它请求。
const llmRequestHeaderCapture = new AsyncLocalStorage<LlmRequestHeaderCapture>()

/** 按 HTTP Header 名大小写不敏感的规则合并重复字段，并保留多值顺序。 */
function appendHeader(headers: Record<string, string>, name: string, value: string): void {
  const key = name.toLowerCase()
  headers[key] = headers[key] === undefined ? value : `${headers[key]}, ${value}`
}

/** 读取 Undici 在构造请求时补齐的 Fetch 默认头，供未到达发送阶段时诊断网络失败。 */
function headersFromUndiciList(value: unknown): Record<string, string> | undefined {
  if (!Array.isArray(value)) return undefined
  const headers: Record<string, string> = {}
  for (let index = 0; index + 1 < value.length; index += 2) {
    const name = value[index]
    const headerValue = value[index + 1]
    if (typeof name === 'string' && typeof headerValue === 'string') appendHeader(headers, name, headerValue)
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

/** 解析 Undici 即将写入 socket 的头，并补上其单独维护的 Content-Length。 */
function headersFromUndiciSend(value: unknown, contentLength: unknown): Record<string, string> | undefined {
  if (typeof value !== 'string') return undefined
  const headers: Record<string, string> = {}
  const lines = value.split(/\r?\n/u)
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    appendHeader(headers, line.slice(0, separator).trim(), line.slice(separator + 1).trim())
  }
  if (typeof contentLength === 'number' && Number.isFinite(contentLength) && contentLength > 0 && headers['content-length'] === undefined) {
    headers['content-length'] = String(contentLength)
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

channel('undici:request:create').subscribe((message) => {
  const capture = llmRequestHeaderCapture.getStore()
  const request = (message as { request?: UndiciRequestDiagnostic }).request
  if (!capture || !request || (capture.request && capture.request !== request)) return
  capture.request = request
  const headers = headersFromUndiciList(request.headers)
  if (headers) capture.headers = headers
})

channel('undici:client:sendHeaders').subscribe((message) => {
  const capture = llmRequestHeaderCapture.getStore()
  const diagnostic = message as { request?: UndiciRequestDiagnostic; headers?: unknown }
  if (!capture || !diagnostic.request || (capture.request && capture.request !== diagnostic.request)) return
  capture.request = diagnostic.request
  const headers = headersFromUndiciSend(diagnostic.headers, diagnostic.request.contentLength)
  if (!headers) return
  capture.headers = headers
  capture.resolveHeaders?.(headers)
})

/** 等 Undici 暴露真实发送头后再生成 Trace；其它 fetch 实现则退回显式请求头快照。 */
async function fetchWithLlmRequestHeaderTrace(
  endpoint: string,
  init: RequestInit,
  explicitHeaders: Record<string, string>,
  onRequestHeaders?: (headers: Record<string, string>) => void,
): Promise<Response> {
  if (!onRequestHeaders) return fetch(endpoint, init)

  let resolveHeaders!: (headers: Record<string, string>) => void
  const headersObserved = new Promise<Record<string, string>>((resolve) => { resolveHeaders = resolve })
  const capture: LlmRequestHeaderCapture = { resolveHeaders }
  let responsePromise: Promise<Response>
  try {
    responsePromise = llmRequestHeaderCapture.run(capture, () => fetch(endpoint, init))
  } catch (error) {
    onRequestHeaders(capture.headers ?? explicitHeaders)
    throw error
  }

  let firstResult: { kind: 'headers'; headers: Record<string, string> } | { kind: 'response'; response: Response }
  try {
    firstResult = await Promise.race([
      headersObserved.then((headers) => ({ kind: 'headers' as const, headers })),
      responsePromise.then((response) => ({ kind: 'response' as const, response })),
    ])
  } catch (error) {
    onRequestHeaders(capture.headers ?? explicitHeaders)
    throw error
  }

  onRequestHeaders(firstResult.kind === 'headers' ? firstResult.headers : capture.headers ?? explicitHeaders)
  return firstResult.kind === 'response' ? firstResult.response : responsePromise
}

interface RequestPacerState {
  nextRequestAt: number
  cooldownUntil: number
  consecutiveRateLimitFailures: number
  lastRateLimitAt: number
  queue: Promise<void>
}

// Core 每次 LLM 补全都可能创建新客户端，因此限速状态必须跨客户端实例共享。
const requestPacers = new Map<string, RequestPacerState>()

/** 支持的 LLM 服务商协议；默认值保持 OpenAI 兼容端点的现有行为。 */
export type LlmProvider = 'openai-compatible' | 'opencode-go'

/** 流式增量回调的载荷。 */
export interface LlmDelta {
  content?: string
  reasoning?: string
  /** 由运行时注入：本次补全所属会话，供事件流按会话路由。 */
  sessionId?: string
  /** 由运行时注入：同一次补全内相同、跨次不同，前端据此分轮渲染。 */
  turnId?: string
}

/** LlmClient 配置：密钥、Base URL 与模型名来自受信任来源。 */
export interface LlmClientConfig {
  apiKey: string
  baseUrl: string
  model: string
  /** 服务商协议；仅 opencode-go 会增加其专用会话请求头。 */
  provider?: LlmProvider
  /** 可选的客户端身份头；未配置时保留 Fetch 的默认 User-Agent。 */
  userAgent?: string
  /** 模型允许的思考强度；未配置时不向服务端发送该字段。 */
  reasoningEffort?: string
  /** 请求超时毫秒数，默认 30 秒。 */
  timeoutMs?: number
  /** 同一接入点凭据的请求最小开始间隔；0 表示不主动降频。 */
  minRequestIntervalMs?: number
  /** 同一接入点凭据共享限速状态的标识；不提供时使用 endpoint 与 API Key 组合。 */
  rateLimitKey?: string
  /** 最大重试次数（0-5），默认 3。429 最多重试 2 次并共享冷却；网络错误、408/425、5xx 和特定模糊 400 使用指数退避；其它 4xx 不重试。 */
  maxRetries?: number
  /**
   * 调试钩子。仅用于 verbose 排障：打印发给 LLM 的完整请求体与收到的原始响应。
   * 默认不注入。开启时会输出 Prompt 正文与模型原文 —— 这是有意为之的调试模式，
   * 生产环境不应开启。
   */
  trace?: (event: LlmTraceEvent) => void
  /**
   * 流式回调。提供时使用 stream:true 调用端点，每收到文本/reasoning 增量时回调。
   * 最终结果仍通过 complete() 返回值交付，回调仅用于实时展示。
   */
  onDelta?: (delta: LlmDelta) => void
}

/** 一次 LLM 调用的跟踪事件。 */
export interface LlmTraceEvent {
  /** 本次模型调用的宿主用途分类。 */
  purpose?: string
  requestId: string
  /** 单次 LLM 调用所属的 Harness Run 请求 ID。 */
  parentRequestId?: string
  phase: 'request' | 'response' | 'error'
  /** 网络请求尝试序号，从 1 开始；同一逻辑请求的重试共享 requestId。 */
  attempt?: number
  /** 实际 HTTP 状态；网络连接失败时没有状态码。 */
  httpStatus?: number
  /** Fetch 解码后的响应头快照，不代表原始 wire bytes。 */
  responseHeaders?: Record<string, string>
  /** Fetch 解码后的响应正文预览，不代表原始 wire bytes。 */
  responseText?: string
  responseTextTruncated?: boolean
  /** 响应正文 UTF-8 解码实体字节数；流式响应按实际读取字节计数。 */
  responseBytes?: number
  responseParseStatus?: 'json' | 'sse' | 'invalid_json'
  retryReason?: string
  /** 发给端点的 HTTP 请求体。request 阶段有值。 */
  body?: Record<string, unknown>
  /** Node Fetch/Undici 即将发出的请求头；可能包含凭证，日志消费者必须默认脱敏。 */
  requestHeaders?: Record<string, string>
  /** Core 创建的有界 JSON 响应投影；不会保存完整任意响应对象。 */
  responseBody?: unknown
  durationMs: number
  error?: unknown
  /** Runtime-injected session id. */
  sessionId?: string
  /** From response.usage when available. */
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  /** Prompt 缓存命中/未命中 token（DeepSeek prompt_cache_* 或 OpenAI cached_tokens）。 */
  cacheHitTokens?: number
  cacheMissTokens?: number
}

/** 一次补全请求：input 为最新用户输入，messages 为会话历史，tools 为可调用工具声明。 */
export interface LlmClientRequest {
  /** 本次模型调用的宿主用途分类，不进入模型请求正文。 */
  purpose?: string
  input?: string
  context: Record<string, unknown>
  /** 可选的单次 LLM 调用 ID；重试 Trace 沿用该值。 */
  requestId?: string
  /** 可选的上游请求 ID，用于将 LLM Trace 关联回 Harness Run。 */
  parentRequestId?: string
  /** 发起本次补全的会话标识，由 harness 注入；运行时据此给流式回调标注会话。 */
  sessionId?: string
  /** 由宿主运行边界注入；停止会话时取消正在等待的 HTTP 请求。 */
  signal?: AbortSignal
  messages: SessionMessage[]
  systemPrompt?: string
  /** 已注册工具的 JSON Schema 声明；为空或省略时不发送 tools 字段。 */
  tools?: ToolSchema[]
  /** Core 已作出控制决策时约束模型输出为最终回答或指定工具。 */
  toolChoice?: { type: 'none' } | { type: 'tool'; toolName: string }
  /** Core 已选工具时关闭并行工具调用；省略时保持既有 Provider 默认行为。 */
  parallelToolCalls?: boolean
  /** 期望模型返回 JSON 对象；由 prompt 的输出协议声明驱动。 */
  responseFormatJson?: boolean
}

/** OpenAI Chat Completions 兼容客户端接口。 */
export interface LlmClient {
  complete(request: LlmClientRequest): Promise<LlmResult>
}

/** OpenAI 协议消息。tool 角色必须带 tool_call_id，否则真实端点返回 400。 */
type OpenAiMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; content: string; tool_call_id: string }

/** 统一序列化消息内容：字符串原样，其余 JSON 化。 */
function serialize(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content)
}

/** 把会话消息转换为 OpenAI 协议消息。 */
function toOpenAiMessages(request: LlmClientRequest): OpenAiMessage[] {
  const messages: OpenAiMessage[] = []
  if (request.systemPrompt) messages.push({ role: 'system', content: request.systemPrompt })
  if (Object.keys(request.context).length > 0) {
    messages.push({ role: 'system', content: `context: ${JSON.stringify(request.context)}` })
  }
  for (const message of request.messages) {
    if (message.role === 'system') {
      messages.push({ role: 'system', content: serialize(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      const content = message.content === null || message.content === undefined ? null : serialize(message.content)
      messages.push({
        role: 'assistant',
        content,
        ...(message.toolCalls && message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.callId,
                type: 'function' as const,
                function: { name: call.toolName, arguments: JSON.stringify(call.input ?? {}) },
              })),
            }
          : {}),
      })
      continue
    }
    if (message.role === 'tool') {
      messages.push({ role: 'tool', content: serialize(message.content), tool_call_id: message.callId })
      continue
    }
    messages.push({ role: 'user', content: serialize(message.content) })
  }
  if (request.input) messages.push({ role: 'user', content: request.input })
  return messages
}

/** 解析单个 tool_call 条目；结构不合法时返回 null。 */
function parseToolCall(raw: unknown, index: number): ToolCall | null {
  const call = raw as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
  const functionCall = call.function
  if (!functionCall || typeof functionCall.name !== 'string') return null
  let input: unknown = {}
  if (typeof functionCall.arguments === 'string' && functionCall.arguments.length > 0) {
    try {
      input = JSON.parse(functionCall.arguments)
    } catch {
      return null
    }
  }
  // 少数端点不回 id；用索引兜一个稳定值，避免多调用共用同一 callId。
  const callId = typeof call.id === 'string' && call.id.length > 0 ? call.id : `call-${index}-${Math.random().toString(36).slice(2)}`
  return { callId, toolName: functionCall.name, input }
}

/** 从 OpenAI 响应中提取最终文本或本轮全部工具调用；结构不合法时返回 null。 */
function extractResult(payload: unknown): LlmResult | null {
  if (typeof payload !== 'object' || payload === null) return null
  const record = payload as { choices?: unknown; finish_reason?: unknown }
  if (!Array.isArray(record.choices) || record.choices.length === 0) return null
  const choice = record.choices[0] as {
    message?: { content?: unknown; tool_calls?: unknown; reasoning_content?: unknown }
    finish_reason?: unknown
  } | undefined
  const message = choice?.message
  if (!message) return null
  // OpenAI 兼容端点可能把 finish_reason 放在 choice 内，也可能放在顶层；两者都读，后者兜底。
  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason
    : typeof record.finish_reason === 'string' ? record.finish_reason : null
  // DeepSeek 等模型在 message.reasoning_content 里返回思考链，透传给 UI 展示。
  const reasoning = typeof message.reasoning_content === 'string' && message.reasoning_content.trim()
    ? message.reasoning_content
    : undefined
  const toolCalls = message.tool_calls
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const calls: ToolCall[] = []
    for (const [index, raw] of toolCalls.entries()) {
      const parsed = parseToolCall(raw, index)
      if (!parsed) return null
      calls.push(parsed)
    }
    return {
      type: 'tool_calls',
      calls,
      // OpenAI 兼容接口允许同一轮同时返回 content 和 tool_calls，正文需要与调用一起透传。
      ...(typeof message.content === 'string' && message.content ? { content: message.content } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(finishReason ? { finishReason } : {}),
    }
  }
  return { type: 'final', output: typeof message.content === 'string' ? message.content : '', ...(reasoning ? { reasoning } : {}), ...(finishReason ? { finishReason } : {}) }
}

function parseUsage(payload: unknown): Pick<LlmTraceEvent, 'promptTokens' | 'completionTokens' | 'totalTokens' | 'cacheHitTokens' | 'cacheMissTokens'> {
  const result: Pick<LlmTraceEvent, 'promptTokens' | 'completionTokens' | 'totalTokens' | 'cacheHitTokens' | 'cacheMissTokens'> = {}
  if (typeof payload !== 'object' || payload === null) return result
  const usage = (payload as {
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      total_tokens?: number
      prompt_cache_hit_tokens?: number
      prompt_cache_miss_tokens?: number
      prompt_tokens_details?: { cached_tokens?: number }
    }
  }).usage
  if (!usage) return result
  if (typeof usage.prompt_tokens === 'number') result.promptTokens = usage.prompt_tokens
  if (typeof usage.completion_tokens === 'number') result.completionTokens = usage.completion_tokens
  if (typeof usage.total_tokens === 'number') result.totalTokens = usage.total_tokens
  // DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens
  if (typeof usage.prompt_cache_hit_tokens === 'number') result.cacheHitTokens = usage.prompt_cache_hit_tokens
  if (typeof usage.prompt_cache_miss_tokens === 'number') result.cacheMissTokens = usage.prompt_cache_miss_tokens
  // OpenAI：prompt_tokens_details.cached_tokens（命中即算缓存，其余 prompt 为未命中）
  if (typeof usage.prompt_tokens_details?.cached_tokens === 'number') {
    result.cacheHitTokens = usage.prompt_tokens_details.cached_tokens
    if (typeof usage.prompt_tokens === 'number') {
      result.cacheMissTokens = Math.max(0, usage.prompt_tokens - usage.prompt_tokens_details.cached_tokens)
    }
  }
  return result
}

/**
 * 提取端点错误正文里的可读原因。
 *
 * OpenAI 兼容端点的错误形如 { error: { message, code, type } }，但各家不完全一致，
 * 所以逐层降级：结构化 message → code → 原始文本截断。
 * 只取错误描述，不回显整个正文 —— 那里可能带上请求回显。
 */
interface ParsedLlmHttpError {
  detail: string
  code?: string
  type?: string
  retryableOpaque400: boolean
  rawText?: string
  parsedBody?: unknown
}

async function readErrorResponse(response: { status: number; text(): Promise<string> }): Promise<ParsedLlmHttpError> {
  let raw: string
  try {
    raw = await response.text()
  } catch {
    return { detail: '', retryableOpaque400: false }
  }
  if (!raw.trim()) return { detail: '', retryableOpaque400: false, rawText: raw }
  try {
    const payload: unknown = JSON.parse(raw)
    const record = typeof payload === 'object' && payload !== null ? payload as {
      error?: { message?: unknown; code?: unknown; type?: unknown }
      message?: unknown
      code?: unknown
      type?: unknown
    } : {}
    const nested = record.error ?? record
    const message = typeof nested.message === 'string' ? nested.message.trim() : ''
    const code = typeof nested.code === 'string' && nested.code.trim() ? nested.code.trim() : undefined
    const type = typeof nested.type === 'string' ? nested.type.trim() : ''
    const detail = message
      || (code ? `code=${code}` : '')
      || (typeof nested.type === 'string' && nested.type.trim() ? `type=${nested.type}` : '')
      || (typeof record.message === 'string' && record.message.trim() ? record.message.trim() : '')
    // 仅对服务端返回的无具体原因 trace_id 拒绝重试；其它 400 通常是稳定的请求参数错误。
    const retryableOpaque400 = response.status === 400
      && type === 'invalid_request_error'
      && /^invalid request error\s+trace_id:\s*[a-z0-9_-]+$/i.test(message)
    return {
      detail: detail || (raw.length > 300 ? `${raw.slice(0, 300)}…` : raw),
      ...(code ? { code } : {}),
      ...(type ? { type } : {}),
      retryableOpaque400,
      rawText: raw,
      parsedBody: payload,
    }
  } catch {
    // 不是 JSON，退回原始文本。
  }
  return { detail: raw.length > 300 ? `${raw.slice(0, 300)}…` : raw, retryableOpaque400: false, rawText: raw }
}

/** 安全发出 Trace；诊断消费者异常不能改变模型请求结果。 */
function emitLlmTrace(trace: ((event: LlmTraceEvent) => void) | undefined, event: LlmTraceEvent): void {
  if (!trace) return
  try {
    trace(event)
  } catch {
    // Trace 是旁路诊断；下游写盘失败不能影响模型请求。
  }
}

/** 计算 UTF-8 字节数，避免为大字符串创建额外编码缓冲区。 */
function utf8ByteLength(value: string): number {
  let length = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    length += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }
  return length
}

/** 按 UTF-8 字节上限截断文本，不拆分 Unicode 码点。 */
function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (utf8ByteLength(value) <= maxBytes) return { value, truncated: false }
  let result = ''
  let used = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    const bytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (used + bytes > maxBytes) break
    result += character
    used += bytes
  }
  return { value: result, truncated: true }
}

/**
 * 将 Provider JSON 投影限制在固定字节预算内；遍历时同步停止，避免先复制完整响应再截断。
 * 截断状态由事件字段单独表达，投影本身保持可序列化的 JSON 值。
 */
function boundedJsonProjection(value: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  let truncated = false

  const project = (current: unknown, budget: number, depth: number): unknown => {
    if (current === null || typeof current === 'boolean' || typeof current === 'number') return current
    if (typeof current === 'string') {
      const fullBytes = utf8ByteLength(current) + 2
      if (fullBytes <= budget) return current
      truncated = true
      return truncateUtf8(current, Math.max(0, budget - 2)).value
    }
    if (typeof current !== 'object' || budget < 2) {
      truncated = true
      return null
    }
    if (depth >= 24) {
      truncated = true
      return null
    }

    if (Array.isArray(current)) {
      const result: unknown[] = []
      let used = 2 // 左右括号
      for (const item of current) {
        const separatorBytes = result.length > 0 ? 1 : 0
        const childBudget = budget - used - separatorBytes - 1 // 预留数组结束符
        if (childBudget < 1) {
          truncated = true
          break
        }
        const child = project(item, childBudget, depth + 1)
        const childBytes = utf8ByteLength(JSON.stringify(child) ?? 'null')
        if (used + separatorBytes + childBytes + 1 > budget) {
          truncated = true
          break
        }
        result.push(child)
        used += separatorBytes + childBytes
      }
      if (result.length < current.length) truncated = true
      return result
    }

    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    let used = 2 // 左右花括号
    for (const key in current) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue
      const keyJson = JSON.stringify(key)
      const keyBytes = utf8ByteLength(keyJson)
      const separatorBytes = Object.keys(result).length > 0 ? 1 : 0
      const childBudget = budget - used - separatorBytes - keyBytes - 2 // 冒号和对象结束符
      if (childBudget < 1) {
        truncated = true
        break
      }
      const child = project((current as Record<string, unknown>)[key], childBudget, depth + 1)
      const childBytes = utf8ByteLength(JSON.stringify(child) ?? 'null')
      const propertyBytes = separatorBytes + keyBytes + 1 + childBytes
      if (used + propertyBytes + 1 > budget) {
        truncated = true
        break
      }
      Object.defineProperty(result, key, { value: child, enumerable: true, configurable: true, writable: true })
      used += propertyBytes
    }
    return result
  }

  const projected = project(value, maxBytes, 0)
  const serialized = JSON.stringify(projected) ?? 'null'
  if (utf8ByteLength(serialized) <= maxBytes) return { value: projected, truncated }
  truncated = true
  return { value: null, truncated }
}

/** 复制响应头的有限快照；保留未知服务商 Header，同时限制总字节。 */
function boundedResponseHeaders(headers: { forEach?: (callback: (value: string, key: string) => void) => void } | undefined): Record<string, string> | undefined {
  if (!headers?.forEach) return undefined
  const result: Record<string, string> = Object.create(null) as Record<string, string>
  let used = 2
  let truncated = false
  headers.forEach((value, name) => {
    if (truncated) return
    const key = name.toLowerCase()
    const keyBytes = utf8ByteLength(JSON.stringify(key))
    const available = MAX_TRACE_RESPONSE_HEADER_BYTES - used - keyBytes - 3
    if (available < 0) {
      truncated = true
      return
    }
    const limited = truncateUtf8(value, available)
    const pairBytes = keyBytes + 1 + utf8ByteLength(JSON.stringify(limited.value)) + (Object.keys(result).length > 0 ? 1 : 0)
    if (used + pairBytes > MAX_TRACE_RESPONSE_HEADER_BYTES) {
      truncated = true
      return
    }
    Object.defineProperty(result, key, { value: limited.value, enumerable: true, configurable: true, writable: true })
    used += pairBytes
    truncated ||= limited.truncated
  })
  return Object.keys(result).length > 0 ? result : undefined
}

/** 创建 OpenAI Chat Completions 兼容 HTTP 客户端，统一错误标准化为 AgentKitError。 */
export function createLlmClient(config: LlmClientConfig): LlmClient {
  const timeoutMs = config.timeoutMs ?? 30_000
  const maxRetries = Math.max(0, Math.min(5, config.maxRetries ?? 3))
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const minRequestIntervalMs = config.minRequestIntervalMs ?? 0
  if (!Number.isInteger(minRequestIntervalMs) || minRequestIntervalMs < 0 || minRequestIntervalMs > 60_000) {
    throw new RangeError('minRequestIntervalMs 必须是 0 到 60000 之间的整数')
  }
  const rateLimitKey = config.rateLimitKey ?? `${endpoint}\u0000${config.apiKey}`
  const trace = config.trace

  return {
    async complete(request) {
      const requestId = request.requestId ?? `llm-${Math.random().toString(36).slice(2, 9)}`
      const parentRequestId = request.parentRequestId
      const purpose = request.purpose
      const requestTrace = trace
        ? (event: LlmTraceEvent) => emitLlmTrace(trace, {
            ...event,
            ...(parentRequestId !== undefined ? { parentRequestId } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
          })
        : undefined
      const body: Record<string, unknown> = {
        model: config.model,
        messages: toOpenAiMessages(request),
        // 不发 tools 模型就不知道有哪些工具可调，工具调用链路整体不可达。
        ...(request.tools && request.tools.length > 0
          ? { tools: request.tools.map((tool) => ({ type: 'function', function: tool })) }
          : {}),
        // 保持旧请求体不变；仅 Core 明确授予工具或最终回答权限时发送约束字段。
        ...(request.toolChoice
          ? {
              tool_choice: request.toolChoice.type === 'none'
                ? 'none'
                : { type: 'function', function: { name: request.toolChoice.toolName } },
            }
          : {}),
        ...(request.parallelToolCalls !== undefined ? { parallel_tool_calls: request.parallelToolCalls } : {}),
        ...(request.responseFormatJson ? { response_format: { type: 'json_object' } } : {}),
        ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
        ...(config.onDelta ? { stream: true } : {}),
      }
      const requestHeaders = buildRequestHeaders(config, request.sessionId)

      if (config.onDelta) {
        return completeStream(endpoint, config, body, requestId, requestTrace, requestHeaders, request, timeoutMs, maxRetries, minRequestIntervalMs, rateLimitKey)
      }
      return completeJson(endpoint, config, body, requestId, requestTrace, requestHeaders, request.sessionId, request.signal, timeoutMs, maxRetries, minRequestIntervalMs, rateLimitKey)
    },
  }
}

/** 构造所有 LLM 请求共用的 Header，避免流式与非流式路径行为不一致。 */
function buildRequestHeaders(config: LlmClientConfig, sessionId: string | undefined): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${config.apiKey}`,
    ...(config.userAgent === undefined ? {} : { 'user-agent': config.userAgent }),
    ...(config.provider === 'opencode-go' && sessionId ? { 'x-opencode-session': sessionId } : {}),
  }
}

async function completeJson(
  endpoint: string,
  config: LlmClientConfig,
  body: Record<string, unknown>,
  requestId: string,
  trace: ((event: LlmTraceEvent) => void) | undefined,
  requestHeaders: Record<string, string>,
  sessionId: string | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  maxRetries: number,
  minRequestIntervalMs: number,
  rateLimitKey: string,
): Promise<LlmResult> {
  let lastError: AgentKitError | null = null
  let retryDelayBeforeAttemptMs = 0
  let rateLimitRetries = 0
  let nextRetryReason: string | undefined
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptNumber = attempt + 1
    const retryReason = nextRetryReason
    nextRetryReason = undefined
    if (retryDelayBeforeAttemptMs > 0) {
      await waitForRetryDelay(retryDelayBeforeAttemptMs, signal)
      retryDelayBeforeAttemptMs = 0
    }
    await waitForLlmRequestStart({
      endpoint,
      rateLimitKey,
      minRequestIntervalMs,
      ...(signal ? { signal } : {}),
    })
    const startedAt = Date.now()
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onRequestHeadersCaptured = trace
      ? (headers: Record<string, string>) => emitLlmTrace(trace, {
          requestId,
          phase: 'request',
          attempt: attemptNumber,
          body,
          requestHeaders: { ...headers },
          durationMs: 0,
          ...(retryReason ? { retryReason } : {}),
          ...(sessionId ? { sessionId } : {}),
        })
      : undefined
    try {
      let response: {
        ok: boolean
        status: number
        headers?: { get(name: string): string | null; forEach?: (callback: (value: string, key: string) => void) => void }
        json(): Promise<unknown>
        text(): Promise<string>
      }
      try {
        response = await fetchWithLlmRequestHeaderTrace(endpoint, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(body),
          signal: controller.signal,
        }, requestHeaders, onRequestHeadersCaptured)
      } catch (error) {
        if (signal?.aborted) throw error
        emitLlmTrace(trace, { requestId, ...(sessionId ? { sessionId } : {}), phase: 'error', attempt: attemptNumber, durationMs: Date.now() - startedAt, error })
        lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 请求失败', { cause: error })
        if (attempt < maxRetries) {
          nextRetryReason = 'network_error'
          retryDelayBeforeAttemptMs = transientRetryDelay(attempt)
          continue
        }
        throw lastError
      }
      if (!response.ok) {
        const errorResponse = await readErrorResponse(response)
        const retryAfter = response.headers?.get('retry-after') ?? null
        const validRetryAfter = parseRetryAfterMs(retryAfter) === undefined ? null : retryAfter
        const rateLimitCooldownMs = response.status === 429
          ? recordLlmRateLimit(endpoint, rateLimitKey, validRetryAfter)
          : undefined
        const boundedErrorBody = errorResponse.parsedBody === undefined
          ? undefined
          : boundedJsonProjection(errorResponse.parsedBody, MAX_TRACE_RESPONSE_DATA_BYTES)
        const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
        const responseTextPreview = errorResponse.parsedBody === undefined && errorResponse.rawText !== undefined
          ? truncateUtf8(errorResponse.rawText, MAX_TRACE_RESPONSE_DATA_BYTES)
          : undefined
        emitLlmTrace(trace, {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          phase: 'error',
          attempt: attemptNumber,
          httpStatus: response.status,
          ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
          ...(boundedErrorBody ? { responseBody: boundedErrorBody.value } : { responseBody: llmHttpErrorTrace(response.status, errorResponse, retryAfter, rateLimitCooldownMs) }),
          ...(responseTextPreview ? { responseText: responseTextPreview.value } : {}),
          ...(boundedErrorBody?.truncated || responseTextPreview?.truncated ? { responseTextTruncated: true } : {}),
          ...(errorResponse.rawText !== undefined ? { responseBytes: utf8ByteLength(errorResponse.rawText) } : {}),
          responseParseStatus: errorResponse.parsedBody === undefined ? 'invalid_json' : 'json',
          durationMs: Date.now() - startedAt,
          error: llmHttpErrorTrace(response.status, errorResponse, retryAfter, rateLimitCooldownMs),
        })
        lastError = new AgentKitError(
          'LLM_RESPONSE_INVALID',
          formatLlmHttpErrorMessage(response.status, errorResponse, validRetryAfter, rateLimitCooldownMs),
        )
        if (response.status === 429) {
          // 429 按服务端等待时间或共享冷却退避，单次逻辑请求最多额外重试两次。
          if (attempt >= maxRetries || rateLimitRetries >= RATE_LIMIT_MAX_RETRIES
            || rateLimitCooldownMs === undefined || rateLimitCooldownMs > RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS) throw lastError
          rateLimitRetries += 1
          nextRetryReason = `http_${response.status}`
          retryDelayBeforeAttemptMs = rateLimitCooldownMs
          continue
        }
        if ((!isRetryableStatus(response.status) && !errorResponse.retryableOpaque400) || attempt >= maxRetries) throw lastError
        nextRetryReason = `http_${response.status}`
        retryDelayBeforeAttemptMs = transientRetryDelay(attempt, validRetryAfter)
        if (retryDelayBeforeAttemptMs > RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS) throw lastError
        continue
      }
      markLlmRequestSuccess(endpoint, rateLimitKey, startedAt)
      let payload: unknown
      let responseText: string | undefined
      try {
        if (typeof response.text === 'function') {
          responseText = await response.text()
          payload = JSON.parse(responseText)
        } else {
          payload = await response.json()
        }
      } catch {
        const invalidResponseText = responseText
        const preview = invalidResponseText === undefined ? undefined : truncateUtf8(invalidResponseText, MAX_TRACE_RESPONSE_DATA_BYTES)
        const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
        emitLlmTrace(trace, {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          phase: 'error',
          attempt: attemptNumber,
          httpStatus: response.status,
          ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
          ...(preview ? { responseText: preview.value, responseTextTruncated: preview.truncated, responseBytes: utf8ByteLength(invalidResponseText!) } : {}),
          responseParseStatus: 'invalid_json',
          durationMs: Date.now() - startedAt,
        })
        lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 响应不是有效 JSON')
        if (attempt < maxRetries) {
          nextRetryReason = 'invalid_json'
          continue
        }
        throw lastError
      }
      const boundedPayload = trace ? boundedJsonProjection(payload, MAX_TRACE_RESPONSE_DATA_BYTES) : undefined
      const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
      emitLlmTrace(trace, {
        requestId,
        ...(sessionId ? { sessionId } : {}),
        phase: 'response',
        attempt: attemptNumber,
        httpStatus: response.status,
        ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
        ...(boundedPayload ? { responseBody: boundedPayload.value, responseTextTruncated: boundedPayload.truncated } : {}),
        ...(responseText !== undefined ? { responseBytes: utf8ByteLength(responseText) } : {}),
        responseParseStatus: 'json',
        durationMs: Date.now() - startedAt,
        ...parseUsage(payload),
      })
      const result = extractResult(payload)
      if (!result) {
        lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 响应缺少合法 choices 或 tool_calls')
        if (attempt < maxRetries) {
          nextRetryReason = 'invalid_response'
          continue
        }
        throw lastError
      }
      return result
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }
  throw lastError ?? new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 请求失败（重试耗尽）')
}

interface StreamAccumulator {
  content: string
  reasoning: string
  toolCalls: Map<number, { id: string; name: string; arguments: string }>
  finishReason: string | null
  /** 流式过程中遇到的 usage（末尾独立 usage chunk），用于 trace 上报。 */
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
}

async function completeStream(
  endpoint: string,
  config: LlmClientConfig,
  body: Record<string, unknown>,
  requestId: string,
  trace: ((event: LlmTraceEvent) => void) | undefined,
  requestHeaders: Record<string, string>,
  request: LlmClientRequest,
  timeoutMs: number,
  maxRetries: number,
  minRequestIntervalMs: number,
  rateLimitKey: string,
): Promise<LlmResult> {
  const sessionId = request.sessionId
  const onDelta = config.onDelta!
  let lastError: AgentKitError | null = null
  let retryDelayBeforeAttemptMs = 0
  let rateLimitRetries = 0
  let nextRetryReason: string | undefined

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptNumber = attempt + 1
    const retryReason = nextRetryReason
    nextRetryReason = undefined
    if (retryDelayBeforeAttemptMs > 0) {
      await waitForRetryDelay(retryDelayBeforeAttemptMs, request.signal)
      retryDelayBeforeAttemptMs = 0
    }
    await waitForLlmRequestStart({
      endpoint,
      rateLimitKey,
      minRequestIntervalMs,
      ...(request.signal ? { signal: request.signal } : {}),
    })
    const startedAt = Date.now()
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (request.signal?.aborted) controller.abort()
    else request.signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onRequestHeadersCaptured = trace
      ? (headers: Record<string, string>) => emitLlmTrace(trace, {
          requestId,
          phase: 'request',
          attempt: attemptNumber,
          body,
          requestHeaders: { ...headers },
          durationMs: 0,
          ...(retryReason ? { retryReason } : {}),
          ...(sessionId ? { sessionId } : {}),
        })
      : undefined
    try {
      let response: Response
      try {
        response = await fetchWithLlmRequestHeaderTrace(endpoint, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(body),
          signal: controller.signal,
        }, requestHeaders, onRequestHeadersCaptured)
      } catch (error) {
        if (request.signal?.aborted) throw error
        emitLlmTrace(trace, { requestId, ...(sessionId ? { sessionId } : {}), phase: 'error', attempt: attemptNumber, durationMs: Date.now() - startedAt, error })
        lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 请求失败', { cause: error })
        if (attempt < maxRetries) {
          nextRetryReason = 'network_error'
          retryDelayBeforeAttemptMs = transientRetryDelay(attempt)
          continue
        }
        throw lastError
      }

      if (!response.ok) {
        const errorResponse = await readErrorResponse(response)
        const retryAfter = response.headers.get('retry-after')
        const validRetryAfter = parseRetryAfterMs(retryAfter) === undefined ? null : retryAfter
        const rateLimitCooldownMs = response.status === 429
          ? recordLlmRateLimit(endpoint, rateLimitKey, validRetryAfter)
          : undefined
        const boundedErrorBody = errorResponse.parsedBody === undefined
          ? undefined
          : boundedJsonProjection(errorResponse.parsedBody, MAX_TRACE_RESPONSE_DATA_BYTES)
        const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
        const responseTextPreview = errorResponse.parsedBody !== undefined || errorResponse.rawText === undefined
          ? undefined
          : truncateUtf8(errorResponse.rawText, MAX_TRACE_RESPONSE_DATA_BYTES)
        emitLlmTrace(trace, {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          phase: 'error',
          attempt: attemptNumber,
          httpStatus: response.status,
          ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
          ...(boundedErrorBody ? { responseBody: boundedErrorBody.value } : { responseBody: llmHttpErrorTrace(response.status, errorResponse, retryAfter, rateLimitCooldownMs) }),
          ...(responseTextPreview ? { responseText: responseTextPreview.value } : {}),
          ...(boundedErrorBody?.truncated || responseTextPreview?.truncated ? { responseTextTruncated: true } : {}),
          ...(errorResponse.rawText !== undefined ? { responseBytes: utf8ByteLength(errorResponse.rawText) } : {}),
          responseParseStatus: errorResponse.parsedBody === undefined ? 'invalid_json' : 'json',
          durationMs: Date.now() - startedAt,
          error: llmHttpErrorTrace(response.status, errorResponse, retryAfter, rateLimitCooldownMs),
        })
        lastError = new AgentKitError(
          'LLM_RESPONSE_INVALID',
          formatLlmHttpErrorMessage(response.status, errorResponse, validRetryAfter, rateLimitCooldownMs),
        )
        if (response.status === 429) {
          // 429 按服务端等待时间或共享冷却退避，单次逻辑请求最多额外重试两次。
          if (attempt >= maxRetries || rateLimitRetries >= RATE_LIMIT_MAX_RETRIES
            || rateLimitCooldownMs === undefined || rateLimitCooldownMs > RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS) throw lastError
          rateLimitRetries += 1
          nextRetryReason = `http_${response.status}`
          retryDelayBeforeAttemptMs = rateLimitCooldownMs
          continue
        }
        if ((!isRetryableStatus(response.status) && !errorResponse.retryableOpaque400) || attempt >= maxRetries) throw lastError
        nextRetryReason = `http_${response.status}`
        retryDelayBeforeAttemptMs = transientRetryDelay(attempt, validRetryAfter)
        if (retryDelayBeforeAttemptMs > RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS) throw lastError
        continue
      }
      markLlmRequestSuccess(endpoint, rateLimitKey, startedAt)

      // 端点可能忽略 stream:true 返回普通 JSON（某些代理或不支持流式的端点），
      // 或测试 mock 不提供 body/headers。检测 content-type 做 fallback。
      const contentType = response.headers?.get?.('content-type') ?? ''
      if (!contentType.includes('text/event-stream')) {
        let payload: unknown
        let responseText: string | undefined
        try {
          if (typeof response.text === 'function') {
            responseText = await response.text()
            payload = JSON.parse(responseText)
          } else {
            payload = await response.json()
          }
        } catch {
          const preview = responseText === undefined ? undefined : truncateUtf8(responseText, MAX_TRACE_RESPONSE_DATA_BYTES)
          const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
          emitLlmTrace(trace, {
            requestId,
            ...(sessionId ? { sessionId } : {}),
            phase: 'error',
            attempt: attemptNumber,
            httpStatus: response.status,
            ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
            ...(preview ? { responseText: preview.value, responseTextTruncated: preview.truncated, responseBytes: utf8ByteLength(responseText!) } : {}),
            responseParseStatus: 'invalid_json',
            durationMs: Date.now() - startedAt,
          })
          lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 响应不是有效 JSON 也不是 SSE 流')
          if (attempt < maxRetries) {
            nextRetryReason = 'invalid_json'
            continue
          }
          throw lastError
        }
        const boundedPayload = trace ? boundedJsonProjection(payload, MAX_TRACE_RESPONSE_DATA_BYTES) : undefined
        const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
        emitLlmTrace(trace, {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          phase: 'response',
          attempt: attemptNumber,
          httpStatus: response.status,
          ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
          ...(boundedPayload ? { responseBody: boundedPayload.value, responseTextTruncated: boundedPayload.truncated } : {}),
          ...(responseText !== undefined ? { responseBytes: utf8ByteLength(responseText) } : {}),
          responseParseStatus: 'json',
          durationMs: Date.now() - startedAt,
          ...parseUsage(payload),
        })
        const result = extractResult(payload)
        if (!result) {
          lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 响应缺少合法 choices 或 tool_calls')
          if (attempt < maxRetries) {
            nextRetryReason = 'invalid_response'
            continue
          }
          throw lastError
        }
        if (result.type === 'final' && typeof result.output === 'string') {
          onDelta({ content: result.output, ...(result.reasoning ? { reasoning: result.reasoning } : {}) })
        }
        return result
      }

      if (!response.body) {
        lastError = new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 流式响应没有 body')
        const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
        emitLlmTrace(trace, {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          phase: 'error',
          attempt: attemptNumber,
          httpStatus: response.status,
          ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
          responseParseStatus: 'sse',
          durationMs: Date.now() - startedAt,
          error: lastError,
        })
        if (attempt < maxRetries) {
          nextRetryReason = 'missing_sse_body'
          continue
        }
        throw lastError
      }

      const acc: StreamAccumulator = { content: '', reasoning: '', toolCalls: new Map(), finishReason: null }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let streamEnded = false
      let responseBytes = 0

      try {
        while (!streamEnded) {
          const { done, value } = await reader.read()
          if (done) break
          responseBytes += value.byteLength
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed.startsWith('data:')) continue
            const data = trimmed.slice(5).trim()
            if (data === '[DONE]') {
              // [DONE] 是 SSE 协议的响应终止标记；不能依赖上游随后主动关闭连接。
              streamEnded = true
              break
            }
            let chunk: unknown
            try {
              chunk = JSON.parse(data)
            } catch {
              continue
            }
            processStreamChunk(chunk as StreamChunk, acc, onDelta)
          }
        }
      } catch (error) {
        if (request.signal?.aborted) throw error
        const streamError = error instanceof AgentKitError
          ? error
          : new AgentKitError('LLM_RESPONSE_INVALID', '读取 LLM 流式响应失败', { cause: error })
        const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
        emitLlmTrace(trace, {
          requestId,
          ...(sessionId ? { sessionId } : {}),
          phase: 'error',
          attempt: attemptNumber,
          httpStatus: response.status,
          ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
          responseBody: { content_length: acc.content.length, tool_calls: acc.toolCalls.size, finish_reason: acc.finishReason, responseParseStatus: 'sse' },
          responseBytes,
          responseParseStatus: 'sse',
          durationMs: Date.now() - startedAt,
          error: streamError,
        })
        throw streamError
      } finally {
        reader.releaseLock()
      }

      const responseHeadersSnapshot = boundedResponseHeaders(response.headers)
      emitLlmTrace(trace, {
        requestId,
        ...(sessionId ? { sessionId } : {}),
        phase: 'response',
        attempt: attemptNumber,
        httpStatus: response.status,
        ...(responseHeadersSnapshot ? { responseHeaders: responseHeadersSnapshot } : {}),
        responseBody: { content_length: acc.content.length, tool_calls: acc.toolCalls.size, finish_reason: acc.finishReason, responseParseStatus: 'sse' },
        responseBytes,
        responseParseStatus: 'sse',
        durationMs: Date.now() - startedAt,
        // 流式路径的 usage 以末尾独立 chunk 到达，须单独解析并随 trace 上报。
        ...parseUsage({ usage: acc.usage }),
      })

      return assembleStreamResult(acc)
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', abort)
    }
  }
  throw lastError ?? new AgentKitError('LLM_RESPONSE_INVALID', 'LLM 请求失败（重试耗尽）')
}

interface StreamChunk {
  /** 部分兼容端点把 finish_reason 放在 SSE 事件顶层。 */
  finish_reason?: string | null
  choices?: Array<{
    delta?: {
      content?: string
      reasoning_content?: string
      /** OpenCode Go 在流式响应中使用的思考文本字段。 */
      reasoning?: string
      tool_calls?: Array<{
        index: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  /** 流式末尾的独立 usage chunk（无 choices）。 */
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
}

function processStreamChunk(
  chunk: StreamChunk,
  acc: StreamAccumulator,
  onDelta: (delta: { content?: string; reasoning?: string }) => void,
): void {
  // usage 以末尾独立 chunk 到达，先于 choices 判断捕获，避免被 early return 跳过。
  if (chunk.usage) {
    acc.usage = chunk.usage
  }
  const choice = chunk.choices?.[0]
  // 先读顶层 finish_reason，兼容部分代理把终止原因放在 SSE 事件根对象的情况。
  if (chunk.finish_reason) acc.finishReason = chunk.finish_reason
  if (!choice) return
  if (choice.finish_reason) acc.finishReason = choice.finish_reason

  const delta = choice.delta
  if (!delta) return

  if (delta.reasoning_content) {
    acc.reasoning += delta.reasoning_content
    onDelta({ reasoning: delta.reasoning_content })
  }
  if (delta.reasoning) {
    acc.reasoning += delta.reasoning
    onDelta({ reasoning: delta.reasoning })
  }
  if (delta.content) {
    acc.content += delta.content
    onDelta({ content: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const existing = acc.toolCalls.get(tc.index) ?? { id: '', name: '', arguments: '' }
      if (tc.id) existing.id = tc.id
      if (tc.function?.name) existing.name = tc.function.name
      if (tc.function?.arguments) existing.arguments += tc.function.arguments
      acc.toolCalls.set(tc.index, existing)
    }
  }
}

function assembleStreamResult(acc: StreamAccumulator): LlmResult {
  if (acc.toolCalls.size > 0) {
    const calls: ToolCall[] = []
    for (const [index, tc] of acc.toolCalls) {
      let input: unknown = {}
      if (tc.arguments.trim()) {
        try {
          input = JSON.parse(tc.arguments)
        } catch {
          input = {}
        }
      }
      calls.push({ callId: tc.id || `call-${index}`, toolName: tc.name, input })
    }
    return {
      type: 'tool_calls',
      calls,
      // 流式响应中可能先产生正文再产生工具调用，保留已累计的正文供历史恢复。
      ...(acc.content ? { content: acc.content } : {}),
      ...(acc.reasoning ? { reasoning: acc.reasoning } : {}),
      ...(acc.finishReason ? { finishReason: acc.finishReason } : {}),
    }
  }
  return {
    type: 'final',
    output: acc.content,
    ...(acc.reasoning ? { reasoning: acc.reasoning } : {}),
    ...(acc.finishReason ? { finishReason: acc.finishReason } : {}),
  }
}

function isRetryableStatus(status: number | undefined): boolean {
  if (status === undefined) return true
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/** 把上游错误的有限诊断字段写入 trace；不记录完整错误正文或请求回显。 */
function llmHttpErrorTrace(
  status: number,
  error: ParsedLlmHttpError,
  retryAfter: string | null,
  clientCooldownMs?: number,
): Record<string, unknown> {
  return {
    status,
    detail: error.detail,
    ...(error.code ? { code: error.code } : {}),
    ...(error.type ? { type: error.type } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    ...(clientCooldownMs !== undefined ? { clientCooldownMs } : {}),
  }
}

/** 将 Provider 错误转成可供 Assistant 与用户理解的提示，区分限流与模糊 400。 */
function formatLlmHttpErrorMessage(
  status: number,
  error: ParsedLlmHttpError,
  retryAfter: string | null,
  fallbackCooldownMs?: number,
): string {
  const diagnostics = [
    ...(error.code ? [`error_code=${error.code}`] : []),
    ...(error.type ? [`type=${error.type}`] : []),
    ...(error.detail ? [error.detail] : []),
  ]
  const base = `LLM 返回 HTTP ${status}${diagnostics.length > 0 ? `：${diagnostics.join('；')}` : ''}`
  const providerError = `${error.code ?? ''} ${error.type ?? ''} ${error.detail}`.toLowerCase()
  const waitInstruction = retryAfter
    ? `请遵循 Retry-After（${retryAfter}）等待后再重试。`
    : `客户端已对该接入点设置约 ${Math.ceil((fallbackCooldownMs ?? RATE_LIMIT_BACKOFF_BASE_MS) / 1_000)} 秒冷却，请在冷却结束后重试。`

  if (status !== 429 && retryAfter && isRetryableStatus(status)) {
    return `${base}。服务端建议遵循 Retry-After（${retryAfter}）后再重试。`
  }

  if (/\btpm\b|tokens?[\s_-]*per[\s_-]*minute|token.{0,24}(rate|limit|minute)/iu.test(providerError)) {
    return `${base}。服务端错误指向 TPM/Token 速率限制；${waitInstruction}较长上下文也会增加 Token 用量。`
  }
  if (/\brpm\b|\brps\b|requests?[\s_-]*per[\s_-]*(minute|second)|requestbursttoo.?fast/iu.test(providerError)) {
    return `${base}。服务端错误指向请求频率限制（RPM/RPS）；${waitInstruction}`
  }
  if (status === 429 || /requests are too frequent|too many requests|rate.?limit/iu.test(providerError)) {
    return `${base}。服务端未说明是 RPM/RPS 还是 TPM 限额；${waitInstruction}如果请求上下文较大，也可能受到 TPM 限制。`
  }
  if (status === 400 && error.retryableOpaque400) {
    return `${base}。服务端没有说明具体原因；长上下文可能触及 Token 或上下文长度限制，但尚未确认。请勿连续快速重放，可等待约 60 秒后仅重试一次；若仍返回 400，请先缩短上下文或检查请求参数。`
  }
  return base
}

/** 让同一端点凭据的请求按真实开始时间错开；请求耗时已覆盖间隔时不增加等待。 */
/** 给绕过 createLlmClient 的同端点推理请求复用全局调度器，例如模型连通性探测。 */
export async function waitForLlmRequestStart(options: {
  endpoint: string
  rateLimitKey: string
  minRequestIntervalMs: number
  signal?: AbortSignal
}): Promise<void> {
  const { endpoint, rateLimitKey, minRequestIntervalMs, signal } = options
  if (!Number.isInteger(minRequestIntervalMs) || minRequestIntervalMs < 0 || minRequestIntervalMs > 60_000) {
    throw new RangeError('minRequestIntervalMs 必须是 0 到 60000 之间的整数')
  }
  const state = getRequestPacerState(endpoint, rateLimitKey)
  const now = Date.now()
  if (minRequestIntervalMs === 0 && state.cooldownUntil <= now && state.nextRequestAt <= now) return

  // 冷却期内统一阻塞同凭据的新请求；其他时间只串行化预约，不锁住网络请求。
  const previous = state.queue
  let release!: () => void
  state.queue = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    if (signal?.aborted) throw signal.reason
    const remainingMs = Math.max(state.nextRequestAt, state.cooldownUntil) - Date.now()
    // Retry-After 远大于交互式请求可接受时限时直接失败，避免新会话静默挂起很久。
    if (remainingMs > RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS) {
      throw new AgentKitError(
        'LLM_RESPONSE_INVALID',
        `LLM 接入点仍处于限流冷却，请约 ${Math.ceil(remainingMs / 1_000)} 秒后重试。`,
      )
    }
    if (remainingMs > 0) await waitForRetryDelay(remainingMs, signal)
    if (signal?.aborted) throw signal.reason
    state.nextRequestAt = Date.now() + minRequestIntervalMs
  } finally {
    release()
  }
}

/** 获取同一端点凭据共享的调度状态；供正常间隔和 429 冷却共用。 */
function getRequestPacerState(endpoint: string, rateLimitKey: string): RequestPacerState {
  const key = `${endpoint}\u0000${rateLimitKey}`
  let state = requestPacers.get(key)
  if (!state) {
    state = {
      nextRequestAt: 0,
      cooldownUntil: 0,
      consecutiveRateLimitFailures: 0,
      lastRateLimitAt: 0,
      queue: Promise.resolve(),
    }
    requestPacers.set(key, state)
  }
  return state
}

/** 解析 HTTP Retry-After；支持秒数和 HTTP 日期，过去的日期表示可立即重试。 */
function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined
  const normalized = value.trim()
  if (!normalized) return undefined
  const seconds = Number(normalized)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000)
  const timestamp = Date.parse(normalized)
  if (!Number.isFinite(timestamp)) return undefined
  return Math.max(0, timestamp - Date.now())
}

/** 短暂性网络或服务端错误优先遵循 Retry-After，否则使用有上限的等比例退避。 */
function transientRetryDelay(attempt: number, retryAfterHeader: string | null = null): number {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader)
  if (retryAfterMs !== undefined) {
    // 只加正向抖动，避免早于服务端建议时间重试。
    return retryAfterMs + Math.floor(Math.random() * (RETRY_AFTER_JITTER_MAX_MS + 1))
  }
  const ceiling = Math.min(TRANSIENT_BACKOFF_MAX_MS, TRANSIENT_BACKOFF_BASE_MS * 2 ** attempt)
  const floor = Math.ceil(ceiling / 2)
  return floor + Math.floor(Math.random() * (ceiling - floor + 1))
}

/** 收到 429 后设置跨请求冷却，优先采用服务端 Retry-After。 */
function recordLlmRateLimit(endpoint: string, rateLimitKey: string, retryAfterHeader: string | null): number {
  const state = getRequestPacerState(endpoint, rateLimitKey)
  const now = Date.now()
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader ?? null)
  let delayMs: number
  if (retryAfterMs !== undefined) {
    // 只加正向抖动，保证不会早于服务端建议时间再次请求。
    delayMs = retryAfterMs + Math.floor(Math.random() * (RETRY_AFTER_JITTER_MAX_MS + 1))
  } else {
    const ceiling = Math.min(
      RATE_LIMIT_BACKOFF_MAX_MS,
      RATE_LIMIT_BACKOFF_BASE_MS * 2 ** state.consecutiveRateLimitFailures,
    )
    const jitterCap = Math.min(
      RATE_LIMIT_JITTER_MAX_MS,
      Math.max(0, RATE_LIMIT_MAX_IN_REQUEST_WAIT_MS - ceiling),
      RATE_LIMIT_BACKOFF_MAX_MS - ceiling,
    )
    delayMs = ceiling + Math.floor(Math.random() * (jitterCap + 1))
  }

  state.consecutiveRateLimitFailures += 1
  state.lastRateLimitAt = now
  state.cooldownUntil = Math.max(state.cooldownUntil, now + delayMs)
  return Math.max(0, state.cooldownUntil - now)
}

/** 只有在最新一次限流之后发起并成功的请求，才会解除共享冷却。 */
function markLlmRequestSuccess(endpoint: string, rateLimitKey: string, startedAt: number): void {
  const state = requestPacers.get(`${endpoint}\u0000${rateLimitKey}`)
  if (!state || startedAt < state.lastRateLimitAt) return
  state.cooldownUntil = 0
  state.consecutiveRateLimitFailures = 0
}

/** 退避期间仍响应调用方取消，且不占用单次 HTTP 请求的 timeout 预算。 */
function waitForRetryDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}
