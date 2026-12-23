// Free Translate — 免费翻译模型集合（magpie / OpenCode 供应商插件包）。
//
// 一个插件包，多个供应商 = 模型选择器里的多个分组：
//   free-index-translate → 分组 Index-Translate（bilibili，7 个模型，含视觉与超长文档）
//   free-hunyuan         → 分组 Hunyuan Translate（腾讯混元，MT / LLM / 免费通用对话）
//   free-doubao-translate →（规划中）分组 Doubao Translate
//
// magpie 按供应商分组显示模型；想让每种引擎像一个厂牌那样占一组，就只能让
// 每种引擎是一个独立供应商。同一个包导出多个插件函数即可（magpie 把入口模块
// 导出的每个函数都当插件调用）；分组/模型/引擎都在 lib/catalog.mjs 一处登记。
//
// 运行在 magpie 的 Bun 插件宿主里：可以用 fetch / node:* / fs。
// 辅助逻辑不要顶层导出（会被当成插件），统一放进 _internal 供测试使用。

import {
  VIRTUAL_BASE,
  PROVIDERS,
  PROVIDER_IDS,
  modelIdsOf,
  modelListPayloadFor,
  configModelsFor,
  openCodeModelsFor,
} from './lib/catalog.mjs'
import { chat as indexTranslateChat, rawBodyText } from './lib/engines/index-translate.mjs'
import { createHunyuanEngine } from './lib/engines/hunyuan.mjs'
import { jsonResponse, errorResponse } from './lib/http.mjs'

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
 * 为某个供应商 id 生成插件函数（hooks）。
 * @param {string} providerId
 */
function createProviderPlugin(providerId) {
  const provider = PROVIDERS[providerId]
  if (!provider) throw new Error(`unknown provider id: ${providerId}`)

  return async ({ magpie, directory, client } = {}) => {
    // 每个引擎一个处理器；目前都是 { chat({ rawBody, body, init, model, entry }) => Response }
    const engines = {
      'index-translate': { chat: (req) => indexTranslateChat(req) },
      hunyuan: createHunyuanEngine({ directory }),
    }

    /** 接管 magpie 发往虚拟 base 的所有请求（仅本供应商的模型）。 */
    const dispatch = async (input, init) => {
      const url = String(input)
      const path = url.split('?')[0]
      const method = String(init?.method ?? 'GET').toUpperCase()

      if (method === 'GET' && /\/models$/.test(path)) {
        return jsonResponse(modelListPayloadFor(providerId))
      }

      if (!path.includes('/chat/completions')) {
        return errorResponse(404, `${provider.name} does not serve ${method} ${url}`)
      }
      if (method !== 'POST') {
        return errorResponse(405, `chat/completions requires POST, got ${method}`)
      }

      const rawBody = rawBodyText(init?.body)
      const body = decodeBody(rawBody)
      if (!body) return errorResponse(400, 'request body must be a JSON object')

      const model = typeof body.model === 'string' ? body.model : ''
      const entry = Object.hasOwn(provider.models, model) ? provider.models[model] : null
      if (!entry) {
        return errorResponse(
          400,
          `unknown model "${model}" for ${provider.name}; available models: ${modelIdsOf(providerId).join(', ')}`,
        )
      }
      const engine = engines[provider.engine]
      if (!engine) return errorResponse(500, `engine "${provider.engine}" is not wired up`)

      try {
        return await engine.chat({ rawBody, body, init, model, entry })
      } catch (err) {
        if (init?.signal?.aborted) throw err
        return errorResponse(502, `${provider.name} (${provider.engine}) failed: ${String(err?.message ?? err)}`)
      }
    }

    return {
      // 用 ??= 以免覆盖用户在 plugins.json 里的同名配置。
      config: async (cfg) => {
        if (!cfg || typeof cfg !== 'object') return
        cfg.provider ??= {}
        cfg.provider[providerId] ??= {
          name: provider.name,
          npm: '@ai-sdk/openai-compatible',
          api: VIRTUAL_BASE,
          models: configModelsFor(providerId),
        }
      },

      auth: {
        provider: providerId,
        maxConcurrency: 4,
        methods: [
          {
            type: 'api',
            label: `${provider.name}（免费，无需真实 Key，任意非空字符串即可）`,
            placeholder: 'free',
            // 无 authorize：key 原样保存但从不发送给任何上游，只是登录开关。
            // 混元的匿名身份在首个请求时自动注册。
          },
        ],

        // 返回自定义 fetch 完全接管请求；baseURL 只是本地路由前缀，
        // 真实上游由各引擎通过 globalThis.fetch 直接访问（避免递归）。
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== 'api') return {}
          return { baseURL: VIRTUAL_BASE, fetch: dispatch }
        },

        // 免费接口无额度概念：说明本供应商背后的免费引擎即可。
        async usage(getAuth) {
          let auth = null
          try {
            auth = await getAuth()
          } catch {
            auth = null
          }
          if (auth?.type !== 'api') {
            return { plan: provider.name, error: '尚未登录（任意非空 Key 即可启用）', windows: [] }
          }
          const note =
            provider.engine === 'hunyuan'
              ? 'Hunyuan Translate：腾讯混元匿名免费接口（MT / LLM / chat）。无额度概念；上游限流时返回 429，由 magpie 故障转移。'
              : 'Index-Translate：bilibili 免费公网翻译 API。无额度概念；上游限流时返回 429，由 magpie 故障转移。'
          return { plan: `${provider.name} · 免费`, note, windows: [] }
        },
      },

      provider: {
        id: providerId,
        // 静态目录：上游没有统一的 /models 可拉，直接返回白名单（显式构造）。
        async models() {
          return openCodeModelsFor(providerId)
        },
      },
    }
  }
}

// 每个导出函数 = 一个插件 = 一个供应商分组。
export const FreeIndexTranslatePlugin = createProviderPlugin('free-index-translate')
export const FreeHunyuanPlugin = createProviderPlugin('free-hunyuan')

/** Helpers for tests; magpie never calls anything on this object. */
export const _internal = {
  VIRTUAL_BASE,
  PROVIDER_IDS,
  PROVIDERS,
  modelIdsOf,
  createProviderPlugin,
}
