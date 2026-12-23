// 统一模型目录：按上游引擎拆成多个 magpie 供应商，同一个插件包提供。
//
// 为什么按引擎拆成多个供应商：magpie 的模型选择器（以及供应商页面）按
// 「供应商」分组，一个供应商只对应一个组名。想让模型列表像 OpenAI / DeepSeek /
// Qwen 那样分成 Index-Translate、Hunyuan Translate（以及后续的 Doubao Translate）
// 几组，每个引擎就必须是独立供应商。它们仍然由同一个包、一次安装、同一份引擎
// 代码提供，所以目录只在一处维护。
//
// 新增引擎：在 PROVIDERS 里加一个新供应商（名字 + engine + models），在
// lib/engines/ 写一个 chat() 处理器，再到 index.mjs 的 ENGINES 表里挂上，
// 最后导出一个新插件函数（createProviderPlugin('新供应商 id')）即可。

// magpie 只把这个 URL 当成本地路由前缀：请求会被 loader.fetch 全部接管，
// 不会真的发到网络上（.invalid 是保留域名，永远解析不到）。
export const VIRTUAL_BASE = 'https://free-translate.invalid/v1'

// bilibili Index-Translate 免费公网 API（OpenAI chat completions 兼容）。
export const INDEX_TRANSLATE_BASE = 'https://index-translate.bilibili.com/v1'
export const INDEX_TRANSLATE_UA = 'Index-Translate-Client/1.0'

const TEXT = ['text']
const TEXT_IMAGE = ['text', 'image']

/**
 * @typedef {object} CatalogEntry
 * @property {string} name
 * @property {{ context: number, output: number }} limit
 * @property {string[]} input  modalities
 */

/**
 * @typedef {object} ProviderEntry
 * @property {string} name  模型选择器里的分组标题，也是供应商显示名
 * @property {'index-translate' | 'hunyuan'} engine  请求交给哪个引擎处理
 * @property {Record<string, CatalogEntry>} models
 */

/** @type {Record<string, ProviderEntry>} */
export const PROVIDERS = {
  // ---- 分组 1：bilibili Index-Translate（https://github.com/bilibili/Index-Translate）----
  'free-index-translate': {
    name: 'Index-Translate',
    engine: 'index-translate',
    models: {
      'Index-Translate-35B-A3B': {
        name: 'Index-Translate 35B-A3B',
        limit: { context: 24576, output: 4096 },
        input: TEXT_IMAGE,
      },
      'Index-Translate-9B': {
        name: 'Index-Translate 9B',
        limit: { context: 32768, output: 4096 },
        input: TEXT,
      },
      'Index-Translate-2B': {
        name: 'Index-Translate 2B',
        limit: { context: 32768, output: 4096 },
        input: TEXT,
      },
      'Index-Homura-9B': {
        name: 'Index-Homura 9B',
        limit: { context: 32768, output: 4096 },
        input: TEXT,
      },
      'Index-Homura-2B': {
        name: 'Index-Homura 2B',
        limit: { context: 32768, output: 4096 },
        input: TEXT,
      },
      'Index-Nailong-9B': {
        name: 'Index-NativeLong 9B',
        limit: { context: 229376, output: 229376 },
        input: TEXT,
      },
      'Index-Nailong-2B': {
        name: 'Index-NativeLong 2B',
        limit: { context: 262144, output: 262144 },
        input: TEXT,
      },
    },
  },

  // ---- 分组 2：腾讯混元线上翻译（translate.hunyuan.tencent.com，匿名免费接口）----
  // limit 来自参考实现的真机实测：翻译车道输入上限 5000 字符，chat 车道 4000 字。
  'free-hunyuan': {
    name: 'Hunyuan Translate',
    engine: 'hunyuan',
    models: {
      'hunyuan-mt': {
        name: 'Hunyuan MT (fast)',
        limit: { context: 5000, output: 16384 },
        input: TEXT,
      },
      'hunyuan-translate-pro': {
        name: 'Hunyuan Translate (LLM)',
        limit: { context: 5000, output: 16384 },
        input: TEXT,
      },
      'hunyuan-chat': {
        name: 'Hunyuan Chat (free)',
        limit: { context: 4000, output: 16384 },
        input: TEXT,
      },
    },
  },

  // ---- 分组 3（规划中）：豆包网页翻译 ----
  // 'free-doubao-translate': { name: 'Doubao Translate', engine: 'doubao', models: {...} }
}

export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS))

/** 该供应商目录里的模型 id。 */
export function modelIdsOf(providerId) {
  return Object.keys(PROVIDERS[providerId]?.models ?? {})
}

/** 全部已登记的 (providerId, modelId) 对，测试与错误提示用。 */
export function allModelRefs() {
  return PROVIDER_IDS.flatMap((pid) => modelIdsOf(pid).map((id) => `${pid}/${id}`))
}

/**
 * config 钩子里用的模型表：magpie 供应商配置格式。
 * @param {CatalogEntry} entry
 */
function configModel(entry) {
  return {
    name: entry.name,
    limit: { ...entry.limit },
    tool_call: false,
    reasoning: false,
    modalities: { input: [...entry.input], output: ['text'] },
    // 免费公网接口，没有按 token 的计费；magpie 的模型选择器据此显示「免费」。
    free: true,
  }
}

const ZERO_COST = { input: 0, output: 0, cache: { read: 0, write: 0 } }

/**
 * provider.models 钩子里用的模型对象（OpenCode Model 形状）。
 * @param {string} id
 * @param {CatalogEntry} entry
 */
function openCodeModel(id, entry) {
  const inputs = Object.fromEntries(entry.input.map((kind) => [kind, true]))
  return {
    id,
    name: entry.name,
    api: { id, npm: '@ai-sdk/openai-compatible', url: VIRTUAL_BASE },
    limit: { ...entry.limit },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: entry.input.some((kind) => kind !== 'text'),
      toolcall: false,
      input: inputs,
      output: { text: true },
    },
    cost: { ...ZERO_COST, cache: { ...ZERO_COST.cache } },
    free: true,
    variants: {},
    release_date: '',
    status: 'active',
  }
}

/** config 钩子的默认模型表（每次返回新对象，避免宿主持有引用被改写）。 */
export function configModelsFor(providerId) {
  const models = PROVIDERS[providerId]?.models ?? {}
  return Object.fromEntries(Object.entries(models).map(([id, entry]) => [id, configModel(entry)]))
}

/** provider.models 钩子的账号模型表。 */
export function openCodeModelsFor(providerId) {
  const models = PROVIDERS[providerId]?.models ?? {}
  return Object.fromEntries(Object.entries(models).map(([id, entry]) => [id, openCodeModel(id, entry)]))
}

/** OpenAI 风格的 GET /models 响应体（只列该供应商的模型）。 */
export function modelListPayloadFor(providerId) {
  return {
    object: 'list',
    data: modelIdsOf(providerId).map((id) => ({ id, object: 'model', owned_by: providerId })),
  }
}
