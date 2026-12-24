// Free Translate — 免费翻译模型集合（magpie / OpenCode 供应商插件）。
//
// 一个供应商 id（free-translate）聚合多个免费翻译上游：
//   - bilibili Index-Translate（7 个模型，含视觉与超长文档）
//   - 腾讯混元线上翻译（MT / LLM / 免费通用对话 3 条车道）
// 后续引擎（如豆包网页翻译）在 lib/catalog.mjs 登记模型、在 lib/engines/ 加处理器、
// 在 FreeTranslatePlugin 的 engines 表里挂上即可，入口层不感知厂商协议。
//
// 运行在 magpie 的 Bun 插件宿主里：可以用 fetch / node:* / fs。
// magpie 把入口模块导出的每个函数都当插件调用，所以辅助逻辑只放在 _internal。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PROVIDER,
  VIRTUAL_BASE,
  CATALOG,
  MODEL_IDS,
  configModels,
  openCodeModels,
  modelListPayload,
} from './lib/catalog.mjs'
import { chat as indexTranslateChat, rawBodyText } from './lib/engines/index-translate.mjs'
import { createHunyuanEngine } from './lib/engines/hunyuan.mjs'
import { jsonResponse, errorResponse } from './lib/http.mjs'
import { startPageServer } from './lib/page-server.mjs'

// 登录只是启用开关，key 从不发给任何上游；keyless 的 authorize 会自动写入它。
const PLACEHOLDER_KEY = 'free'

/** 把 init.body 解析成对象；不是合法 JSON 对象时返回 null。 */
function decodeBody(rawBody) {
  try {
    const parsed = JSON.parse(rawBody || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 占位 Key 只用来打开供应商：必须是 `{ type: 'api' }` 且 key 为非空字符串。
 * 空白 key 不算登录成功（与登录页「任意非空字符串即可」的约定一致）。
 * @param {any} auth
 */
function hasUsableAuth(auth) {
  return auth?.type === 'api' && typeof auth.key === 'string' && auth.key.trim() !== ''
}

/**
 * 用户已在该供应商下存过账号（`id` 或 `id#…`）吗？只读 host 的登录文件。
 * @param {string | null | undefined} directory
 */
function hasStoredAccount(directory) {
  if (!directory) return false
  try {
    const stored = JSON.parse(readFileSync(join(directory, 'plugin-auth.json'), 'utf8'))
    return Object.keys(stored).some((key) => key === PROVIDER || key.startsWith(`${PROVIDER}#`))
  } catch {
    return false
  }
}

/**
 * 首次安装时自动写入匿名占位账号，让供应商无需任何登录操作即可使用。
 * 用户已登录（包括手动登录的其他账号）时不覆盖；宿主不允许写 auth 时静默跳过，
 * 登录页仍提供 keyless 的一键登录。
 * @param {any} client
 * @param {string | null | undefined} directory
 */
async function seedPlaceholderAccount(client, directory) {
  if (typeof client?.auth?.set !== 'function') return false
  if (hasStoredAccount(directory)) return false
  try {
    await client.auth.set({ path: { id: PROVIDER }, body: { type: 'api', key: PLACEHOLDER_KEY } })
    return true
  } catch {
    return false
  }
}

export const FreeTranslatePlugin = async ({ magpie, directory, client } = {}) => {
  // magpie 加载插件时就写好占位账号：新用户不用打开登录页，直接就能用。
  await seedPlaceholderAccount(client, directory)

  // 每个引擎一个处理器；目前都是 { chat({ rawBody, body, init, model }) => Response }
  const engines = {
    'index-translate': { chat: (req) => indexTranslateChat(req) },
    hunyuan: createHunyuanEngine({ directory }),
  }

  /** 接管 magpie 发往虚拟 base 的所有请求。 */
  const dispatch = async (input, init) => {
    const url = String(input)
    const path = url.split('?')[0]
    const method = String(init?.method ?? 'GET').toUpperCase()

    if (/\/models$/.test(path)) {
      if (method !== 'GET') {
        return errorResponse(405, `models requires GET, got ${method}`)
      }
      return jsonResponse(modelListPayload())
    }

    if (!path.endsWith('/chat/completions')) {
      return errorResponse(404, `Free Translate does not serve ${method} ${url}`)
    }
    if (method !== 'POST') {
      return errorResponse(405, `chat/completions requires POST, got ${method}`)
    }

    const rawBody = rawBodyText(init?.body)
    const body = decodeBody(rawBody)
    if (!body) return errorResponse(400, 'request body must be a JSON object')

    const model = typeof body.model === 'string' && body.model.trim() !== '' ? body.model : ''
    if (!model) {
      return errorResponse(400, 'model must be a non-empty string', {
        param: 'model',
        code: 'invalid_request_error',
      })
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return errorResponse(400, 'messages must be a non-empty array', {
        param: 'messages',
        code: 'invalid_request_error',
      })
    }
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      return errorResponse(400, 'stream must be a boolean', {
        param: 'stream',
        code: 'invalid_request_error',
      })
    }

    const entry = Object.hasOwn(CATALOG, model) ? CATALOG[model] : null
    if (!entry) {
      // OpenAI 对不存在的模型返回 404；magpie 规范也要求模型不可用用 404/403，不用 401。
      return errorResponse(404, `unknown model "${model}"; available models: ${MODEL_IDS.join(', ')}`, {
        param: 'model',
        code: 'model_not_found',
      })
    }
    const engine = engines[entry.engine]
    if (!engine) return errorResponse(500, `engine "${entry.engine}" is not wired up`)

    try {
      return await engine.chat({ rawBody, body, init, model, entry })
    } catch (err) {
      if (init?.signal?.aborted) throw err
      return errorResponse(502, `Free Translate (${entry.engine}) failed: ${String(err?.message ?? err)}`)
    }
  }

  return {
    // 用 ??= 以免覆盖用户在 plugins.json 里的同名配置。
    config: async (cfg) => {
      if (!cfg || typeof cfg !== 'object') return
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: 'Free Translate',
        npm: '@ai-sdk/openai-compatible',
        api: VIRTUAL_BASE,
        models: configModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 4,
      methods: [
        {
          type: 'api',
          // magpie 的 keyless API 方式：不显示 Key 输入框、不提问，点一下登录即可。
          // authorize 给出占位 key；它从不发给任何上游，只是启用开关。
          keyless: true,
          label: '免费使用（无需填写 Key）',
          authorize: async () => ({ type: 'success', key: PLACEHOLDER_KEY }),
        },
      ],

      // 返回自定义 fetch 完全接管请求；baseURL 只是本地路由前缀，
      // 真实上游由各引擎通过 globalThis.fetch 直接访问（避免递归）。
      async loader(getAuth) {
        const auth = await getAuth()
        if (!hasUsableAuth(auth)) return {}
        return { baseURL: VIRTUAL_BASE, fetch: dispatch }
      },

      // 免费接口无额度概念：展示聚合了哪些引擎即可。
      async usage(getAuth) {
        let auth = null
        try {
          auth = await getAuth()
        } catch {
          auth = null
        }
        if (!hasUsableAuth(auth)) {
          return { plan: 'Free Translate', error: '尚未启用（点击登录即可免费启用，无需填写 Key）', windows: [] }
        }
        return {
          plan: 'Free Translate · 免费翻译模型集合',
          note: 'bilibili Index-Translate + 腾讯混元翻译（匿名免费接口）。无额度概念；上游限流时返回 429，由 magpie 故障转移。',
          windows: [],
        }
      },
    },

    provider: {
      id: PROVIDER,
      // 静态目录：上游没有统一的 /models 可拉，直接返回白名单（显式构造）。
      async models() {
        return openCodeModels()
      },
    },
  }
}

// Page host for the companion translation service. magpie's page sandbox has
// no network access, so the sidebar page redirects to this local service; it
// talks to magpie's gateway with the `free-translate/...` models.
let pageServicePromise = null

// NOTE: keep this a named export. A default `{ id, server }` object makes
// magpie's host load only its server function and drop every other plugin
// export (along with the provider hooks).
export async function FreeTranslatePageServer(_input, options) {
  if (!pageServicePromise) {
    pageServicePromise = startPageServer(options && typeof options === 'object' ? options : {}).catch((err) => {
      console.error('[free-translate] page service failed:', err?.message || err)
      return null
    })
  }
  await pageServicePromise
  return {}
}

/** Helpers for tests; magpie never calls anything on this object. */
export const _internal = {
  PROVIDER,
  VIRTUAL_BASE,
  CATALOG,
  MODEL_IDS,
}
