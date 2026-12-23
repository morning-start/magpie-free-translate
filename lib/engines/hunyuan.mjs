// 腾讯混元线上翻译引擎（translate.hunyuan.tencent.com，匿名免费接口）。
//
// 上游只说混元自己的协议，不接受 OpenAI chat completions，所以这一层负责：
//   OpenAI messages ──解析──▶ (原文, 目标语言) / (userPrompt, history)
//        ──混元协议（lib/hunyuan/protocol.mjs）──▶ 译文 / 回答
//        ──包装──▶ chat.completion 或 SSE chunk（lib/hunyuan/openai.mjs）
//
// 三条车道（模型 id 即路由开关）：
//   hunyuan-mt            MT 机翻（JSON，快）
//   hunyuan-translate-pro LLM 翻译（划词 SSE，质量更好）
//   hunyuan-chat          通用对话（plugin/chat AG-UI SSE，免费聊天模型，有每日提问上限）
//
// 适配自 aqiu817/magpie-hunyuan-translate（Apache-2.0，见 NOTICE.md）。
// 与原实现的差异：去掉 16MB 的混元词表 tokenizer，usage 改为按字符数粗估；
// 匿名凭据状态文件名改为本包专用，避免与单独安装的混元插件互相覆盖。

import {
  setStoreDir,
  translate,
  translateLLM,
  chatComplete,
  UpstreamError,
} from '../hunyuan/protocol.mjs'
import {
  extractRequest,
  buildChatPayload,
  chatCompletion,
  sseResponse,
} from '../hunyuan/openai.mjs'
import { jsonResponse, errorResponse } from '../http.mjs'

export const HUNYUAN_IDS = {
  MT: 'hunyuan-mt',
  LLM: 'hunyuan-translate-pro',
  CHAT: 'hunyuan-chat',
}

function contentText(msg) {
  const c = msg?.content
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === 'object' ? String(p.text ?? '') : '')).join('')
  return String(c ?? '')
}

// 上游不回传 token usage；原实现用混元自家 BPE 词表精确估算，这里为了
// 保持包体积精简只做字符数粗估（约 4 字符 ≈ 1 token）。仅供仪表盘参考。
export function estimateTokens(text) {
  const chars = [...String(text ?? '')].length
  return chars === 0 ? 0 : Math.max(1, Math.ceil(chars / 4))
}

export function usageFor(messages, answer) {
  const promptTokens = estimateTokens(messages.map((m) => contentText(m)).join('\n'))
  const completionTokens = estimateTokens(answer)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}

function failure(err) {
  const status = err instanceof UpstreamError ? err.status : 502
  const message = String(err?.message ?? '').trim() || 'unknown hunyuan upstream error'
  return errorResponse(status, message)
}

/**
 * 创建一个混元引擎实例。directory 为宿主配置目录，用于持久化匿名身份。
 * @param {{ directory?: string | null }} [options]
 */
export function createHunyuanEngine({ directory = null } = {}) {
  setStoreDir(directory)

  return {
    /**
     * 处理一条已解析的 OpenAI chat/completions 请求。
     * @param {{ body: any, init?: RequestInit, model: string }} input
     */
    async chat({ body, init, model }) {
      const messages = Array.isArray(body?.messages) ? body.messages : []
      const parsed = extractRequest(messages)
      // OpenAI 只在请求 stream_options.include_usage 时才在末尾多发 usage chunk。
      const includeUsage = body?.stream_options?.include_usage === true

      // 上游是纯文本接口；图片车道（multimodal 请求）显式报错，不静默丢图。
      if (parsed.image) {
        return errorResponse(
          400,
          'Hunyuan models accept text-only input; image translation is not supported by this engine.',
        )
      }

      // 通用对话车道：hunyuan-chat（plugin/chat，无翻译语义，不做语言解析）
      if (model === HUNYUAN_IDS.CHAT) {
        const payload = buildChatPayload(messages)
        if (!payload || !payload.userPrompt.trim()) {
          return errorResponse(400, 'no user message in request')
        }
        try {
          const answer = await chatComplete(payload.userPrompt, payload.history, init?.signal)
          const usage = usageFor(messages, answer)
          if (body?.stream) return sseResponse(answer, model, usage, includeUsage)
          return jsonResponse(chatCompletion(answer, model, usage))
        } catch (err) {
          if (init?.signal?.aborted) throw err
          return failure(err)
        }
      }

      // 翻译车道：hunyuan-translate-pro 走 LLM 引擎，hunyuan-mt 走 MT 引擎
      const { text, target } = parsed
      if (!text) return errorResponse(400, 'no user text to translate')
      const useLLM = model === HUNYUAN_IDS.LLM
      try {
        const { translated } = await (useLLM ? translateLLM : translate)(text, target, init?.signal)
        const usage = usageFor(messages, translated)
        if (body?.stream) return sseResponse(translated, model, usage, includeUsage)
        return jsonResponse(chatCompletion(translated, model, usage))
      } catch (err) {
        if (init?.signal?.aborted) throw err
        return failure(err)
      }
    },
  }
}
