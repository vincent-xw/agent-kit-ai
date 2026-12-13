import { z } from 'zod'

import { AgentKitError } from './errors.js'
import type { RuntimeValueSchema, ToolDefinition, ToolSchema, ToolValueSchema } from './contracts.js'

/** JSON Schema 片段。用宽松的记录类型，因为要发给模型而不是在本地做强校验。 */
type JsonSchema = Record<string, unknown>

/** 区分 Core 内建 Zod 与宿主提供的运行期 Schema。 */
function isRuntimeValueSchema<T>(schema: ToolValueSchema<T>): schema is RuntimeValueSchema<T> {
  return 'kind' in schema && schema.kind === 'json-schema'
}

/**
 * OpenAI 兼容端点对函数名的约束：只允许字母、数字、下划线与连字符。
 * 点号会被拒绝（`Invalid 'tools[0].function.name': string does not match pattern`），
 * 而错误发生在请求端而非注册时，症状是「所有请求都 400」，很难定位到是命名问题。
 * 所以在转换时就挡住。
 */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

/** JSON Schema 里可以承载子 Schema 的坐标，用于递归规范化。 */
const SCHEMA_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems'])
const SCHEMA_CHILD_KEYS = new Set(['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else'])

/** 判断是否为可递归的对象形态 Schema；布尔、数组形式要原样保留。 */
function isSchemaObject(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把 zod 4 产出的 JSON Schema 收敛成发给模型的形状。
 *
 * 只做「减法 + 等价改写」，不补字段：
 * - `$schema` 只声明方言，OpenAI 兼容端点只消费 `parameters` 本身，透传会被部分实现当成未知关键字；
 * - `const` 改写成单值 `enum`：端点对 `enum` 的支持面明显更宽，且与升级前的输出一致；
 * - `z.number().int()` 会带出 ±(2^53-1) 的安全整数边界，这是类型精度说明而非业务约束，纯属噪音；
 * - `z.record` 会带出 `propertyNames: { type: 'string' }`，而 JSON 对象的键本来只能是字符串，无约束时是噪音。
 */
function normalizeSchema(node: JsonSchema): JsonSchema {
  const normalized: JsonSchema = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema') continue
    if (key === 'const') {
      normalized.enum = [value]
      continue
    }
    if (key === 'minimum' && value === -Number.MAX_SAFE_INTEGER) continue
    if (key === 'maximum' && value === Number.MAX_SAFE_INTEGER) continue
    if (key === 'propertyNames') {
      // 只有「任意字符串键」这一种无信息约束可以丢，带 enum / pattern 的键名约束必须保留。
      if (isSchemaObject(value) && Object.keys(value).length === 1 && value.type === 'string') continue
      normalized[key] = isSchemaObject(value) ? normalizeSchema(value) : value
      continue
    }
    if ((key === 'properties' || key === '$defs') && isSchemaObject(value)) {
      normalized[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, isSchemaObject(child) ? normalizeSchema(child) : child]),
      )
      continue
    }
    if (SCHEMA_LIST_KEYS.has(key) && Array.isArray(value)) {
      normalized[key] = value.map((child) => (isSchemaObject(child) ? normalizeSchema(child) : child))
      continue
    }
    if (SCHEMA_CHILD_KEYS.has(key)) {
      normalized[key] = isSchemaObject(value) ? normalizeSchema(value) : value
      continue
    }
    normalized[key] = value
  }
  return normalized
}

/**
 * 把 zod 回调里的 JSON 路径片段还原成字段路径。
 * 旧实现给出的是 `outer.inner`、`list[]`、`choice|0`、`meta.*` 这几种形态，保持同一可读性，
 * 否则报错信息只能指到「某个字段」，排查成本会明显上升。
 */
function formatFieldPath(segments: ReadonlyArray<string | number>): string {
  let path = ''
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (typeof segment === 'number') {
      path += `|${segment}`
      continue
    }
    if (segment === 'properties') {
      const name = segments[index + 1]
      if (typeof name === 'string') {
        path = path === '' ? name : `${path}.${name}`
        index += 1
      }
      continue
    }
    if (segment === 'items') {
      path += '[]'
      continue
    }
    if (segment === 'additionalProperties') {
      path += '.*'
      continue
    }
    // anyOf / oneOf / allOf / prefixItems / contains 是容器片段，本身不是字段名。
  }
  return path === '' ? '(根)' : path
}

/** 单个节点能否被 zod 转换成 JSON Schema。只用于报错定位，不参与正常转换。 */
function canConvert(schema: z.core.$ZodType): boolean {
  try {
    z.toJSONSchema(schema, { io: 'input' })
    return true
  } catch {
    return false
  }
}

/**
 * 定位无法转换的字段，并抛出带工具名与字段路径的 AgentKitError。
 *
 * zod 4 的 `toJSONSchema` 抛错时只有「什么类型不行」，不带路径；这里用 `unrepresentable: 'any'`
 * 再转换一次，借 override 的后序回调（子节点先于父节点）找到第一个自身转换就失败的节点。
 * 定位过程本身失败也不会退回 any，仍然抛错——把未知类型静默降级成 any 会让模型拿到错误的参数契约。
 */
function throwUnsupported(input: z.ZodType, toolName: string): never {
  try {
    z.toJSONSchema(input, {
      io: 'input',
      unrepresentable: 'any',
      override: ({ zodSchema, path }) => {
        if (canConvert(zodSchema)) return
        throw new AgentKitError(
          'TOOL_SCHEMA_UNSUPPORTED',
          `工具 ${toolName} 的字段 ${formatFieldPath(path)} 使用了无法转换为 JSON Schema 的类型`,
        )
      },
    })
  } catch (error) {
    // 定位回调已经给出字段级原因时原样抛出，不覆盖更具体的信息。
    if (error instanceof AgentKitError) throw error
    // zod 转换畸形 Schema（例如 v3 风格的单参 z.record）时会直接崩溃；仍然收敛成稳定错误码，
    // 不把内部 TypeError 泄露给调用方，原始错误挂在 cause 上便于定位。
    throw new AgentKitError(
      'TOOL_SCHEMA_UNSUPPORTED',
      `工具 ${toolName} 的输入 Schema 含有无法转换为 JSON Schema 的类型`,
      { cause: error },
    )
  }
  throw new AgentKitError('TOOL_SCHEMA_UNSUPPORTED', `工具 ${toolName} 的输入 Schema 含有无法转换为 JSON Schema 的类型`)
}

/** 用 zod 4 内置能力把输入 Schema 转成 JSON Schema。 */
function convertToolInput(input: z.ZodType, toolName: string): JsonSchema {
  let converted: JsonSchema
  try {
    // io: 'input' 才符合「模型要产出什么」的语义：带 default 的字段在输入侧可省略，
    // output 侧则会因为一定有值而被计入 required。
    converted = z.toJSONSchema(input, { io: 'input', reused: 'inline' })
  } catch {
    throwUnsupported(input, toolName)
  }
  return normalizeSchema(converted)
}

/** 把工具的输入 Schema 转换为可发给模型的 JSON Schema 声明。 */
export function toToolSchema(tool: ToolDefinition): ToolSchema {
  if (!TOOL_NAME_PATTERN.test(tool.name)) {
    throw new AgentKitError(
      'TOOL_SCHEMA_UNSUPPORTED',
      `工具名 ${tool.name} 不合法：OpenAI 兼容端点只接受字母、数字、下划线与连字符（^[a-zA-Z0-9_-]+$），不能含点号等字符。`,
    )
  }
  // 宿主注入的 json-schema 已是对外契约，原样透传；只有 Zod 需要转换。
  const parameters = isRuntimeValueSchema(tool.input)
    ? tool.input.jsonSchema
    : convertToolInput(tool.input as z.ZodType, tool.name)
  // 顶层必须是 object：OpenAI 的 function parameters 只接受对象形态。
  if (parameters.type !== 'object') {
    throw new AgentKitError('TOOL_SCHEMA_UNSUPPORTED', `工具 ${tool.name} 的输入 Schema 顶层必须是对象`)
  }
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters,
  }
}

/** 批量转换已注册工具。 */
export function toToolSchemas(tools: ToolDefinition[]): ToolSchema[] {
  return tools.map(toToolSchema)
}
