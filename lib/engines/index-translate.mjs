// bilibili Index-Translate 引擎。
//
// 上游本身就是 OpenAI chat completions 兼容的免费公网 API，所以这里只做
// 请求整形 + 透传，不改响应（含 SSE 流式原样返回）：
//   - 关闭 thinking（chat_template_kwargs.enable_thinking = false），否则 CoT 会挤掉译文
//   - 未指定 temperature 时补 0（贪心解码，翻译任务更稳定）
//   - 去掉 tools / tool_choice / parallel_tool_calls / response_format
//   - 带上游要求的 User-Agent，去掉 Origin（浏览器 Origin 会触发 WAF）
//   - 不转发占位 API key（公共接口无需鉴权；将来支持自建端点时再单独处理）
//
// 适配自 Kleistr/magpie-bilibili-translate（MIT），协议细节见其 README。

import {
  INDEX_TRANSLATE_BASE,
  INDEX_TRANSLATE_UA,
} from '../catalog.mjs'
import { errorResponse } from '../http.mjs'

const DROPPED_FIELDS = ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format']

/**
 * 把 init.body 统一成字符串。
 * @param {unknown} body
 */
export function rawBodyText(body) {
  if (typeof body === 'string') return body
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  return String(body ?? '')
}

/**
 * 整形 chat/completions 请求体。不是 JSON 对象就原样返回。
 * @param {string | Uint8Array | ArrayBuffer | null | undefined} body
 */
export function prepareBody(body) {
  if (body == null) return body
  let payload
  try {
    payload = JSON.parse(typeof body === 'string' ? body : rawBodyText(body))
  } catch {
    return body
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return body

  for (const field of DROPPED_FIELDS) delete payload[field]

  const kwargs = payload.chat_template_kwargs
  payload.chat_template_kwargs = {
    ...(kwargs && typeof kwargs === 'object' && !Array.isArray(kwargs) ? kwargs : {}),
    enable_thinking: false,
  }
  if (payload.temperature == null) payload.temperature = 0

  return JSON.stringify(payload)
}

/**
 * 匿名上游不接受“账号”，所以它的 401/403 不是占位 Key 失效。
 * 标上 X-Magpie-Sign-In: kept，magpie 就不会把这唯一的占位账号标成过期、
 * 把整个供应商停用。状态码、响应头与正文（含流）保持上游原样。
 * @param {Response} res
 */
function keepAnonymousAccount(res) {
  if (res.status !== 401 && res.status !== 403) return res
  const headers = new Headers(res.headers)
  headers.set('x-magpie-sign-in', 'kept')
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * 发往 Index-Translate 上游；上游 Response 原样返回。
 * @param {{ rawBody: string, init?: RequestInit }} input
 */
export async function chat({ rawBody, init }) {
  const incoming = new Headers(init?.headers)
  const headers = new Headers()
  headers.set('content-type', 'application/json')
  headers.set('accept', incoming.get('accept') ?? 'application/json')
  headers.set('user-agent', INDEX_TRANSLATE_UA)

  try {
    return keepAnonymousAccount(
      await globalThis.fetch(`${INDEX_TRANSLATE_BASE}/chat/completions`, {
        method: 'POST',
        headers,
        body: prepareBody(rawBody),
        signal: init?.signal,
      }),
    )
  } catch (err) {
    if (init?.signal?.aborted) throw err
    const cause = err?.cause?.message ?? err?.message ?? String(err)
    return errorResponse(502, `Index-Translate network error: ${cause}`)
  }
}
