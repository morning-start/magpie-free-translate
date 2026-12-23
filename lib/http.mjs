// 统一入口与各引擎共用的、极小的 HTTP 辅助函数（OpenAI 兼容错误形状）。

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * OpenAI 的错误 type：429 是限流、5xx 是上游故障，其余按请求错误处理。
 * @param {number} status
 */
function errorType(status) {
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'upstream_error'
  return 'invalid_request_error'
}

/**
 * OpenAI 标准的错误体：{ error: { message, type, param, code } }。
 * param / code 没有具体值时写 null，字段始终存在。
 * @param {number} status
 * @param {string} message
 * @param {{ type?: string, param?: string | null, code?: string | null }} [extra]
 */
export function errorResponse(status, message, extra = {}) {
  return jsonResponse(
    {
      error: {
        message,
        type: extra.type ?? errorType(status),
        param: extra.param ?? null,
        code: extra.code ?? null,
      },
    },
    status,
  )
}
