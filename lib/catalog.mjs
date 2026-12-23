// 统一模型目录：一个 magpie 供应商（free-translate）下的全部免费翻译模型。
//
// 每个条目记录三件事：
//   engine —— 请求该发给哪个上游引擎（index-translate / hunyuan / 后续的 doubao）
//   name / limit / input —— 给 magpie 的模型元数据
//
// 新增引擎时：在这里登记模型，在 lib/engines/ 下写一个 chat() 处理器，
// 再到 index.mjs 的 ENGINES 表里挂上即可。入口层不需要认识每个厂商的协议。

export const PROVIDER = 'free-translate'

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
 * @property {'index-translate' | 'hunyuan'} engine
 * @property {string} name
 * @property {{ context: number, output: number }} limit
 * @property {string[]} input  modalities
 */

/** @type {Record<string, CatalogEntry>} */
export const CATALOG = {
  // ---- bilibili Index-Translate（https://github.com/bilibili/Index-Translate）----
  'Index-Translate-35B-A3B': {
    engine: 'index-translate',
    name: 'Index-Translate 35B-A3B',
    limit: { context: 24576, output: 4096 },
    input: TEXT_IMAGE,
  },
  'Index-Translate-9B': {
    engine: 'index-translate',
    name: 'Index-Translate 9B',
    limit: { context: 32768, output: 4096 },
    input: TEXT,
  },
  'Index-Translate-2B': {
    engine: 'index-translate',
    name: 'Index-Translate 2B',
    limit: { context: 32768, output: 4096 },
    input: TEXT,
  },
  'Index-Homura-9B': {
    engine: 'index-translate',
    name: 'Index-Homura 9B',
    limit: { context: 32768, output: 4096 },
    input: TEXT,
  },
  'Index-Homura-2B': {
    engine: 'index-translate',
    name: 'Index-Homura 2B',
    limit: { context: 32768, output: 4096 },
    input: TEXT,
  },
  'Index-Nailong-9B': {
    engine: 'index-translate',
    name: 'Index-NativeLong 9B',
    limit: { context: 229376, output: 229376 },
    input: TEXT,
  },
  'Index-Nailong-2B': {
    engine: 'index-translate',
    name: 'Index-NativeLong 2B',
    limit: { context: 262144, output: 262144 },
    input: TEXT,
  },

  // ---- 腾讯混元线上翻译（translate.hunyuan.tencent.com，匿名免费接口）----
  // limit 来自参考实现的真机实测：翻译车道输入上限 5000 字符，chat 车道 4000 字。
  'hunyuan-mt': {
    engine: 'hunyuan',
    name: 'Hunyuan MT (fast)',
    limit: { context: 5000, output: 16384 },
    input: TEXT,
  },
  'hunyuan-translate-pro': {
    engine: 'hunyuan',
    name: 'Hunyuan Translate (LLM)',
    limit: { context: 5000, output: 16384 },
    input: TEXT,
  },
  'hunyuan-chat': {
    engine: 'hunyuan',
    name: 'Hunyuan Chat (free)',
    limit: { context: 4000, output: 16384 },
    input: TEXT,
  },
}

export const MODEL_IDS = Object.freeze(Object.keys(CATALOG))

/** @param {string} id */
export function engineOf(id) {
  return Object.hasOwn(CATALOG, id) ? CATALOG[id].engine : null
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
export function configModels() {
  return Object.fromEntries(Object.entries(CATALOG).map(([id, entry]) => [id, configModel(entry)]))
}

/** provider.models 钩子的账号模型表。 */
export function openCodeModels() {
  return Object.fromEntries(Object.entries(CATALOG).map(([id, entry]) => [id, openCodeModel(id, entry)]))
}

/** OpenAI 风格的 GET /models 响应体。 */
export function modelListPayload() {
  return {
    object: 'list',
    data: MODEL_IDS.map((id) => ({ id, object: 'model', created: 0, owned_by: PROVIDER })),
  }
}
