// 统一入口与各引擎共用的、极小的 HTTP 辅助函数（OpenAI 兼容错误形状）。

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * @param {number} status
 * @param {string} message
 */
export function errorResponse(status, message) {
  return jsonResponse(
    {
      error: {
        message,
        type: status >= 500 ? 'upstream_error' : 'invalid_request_error',
        code: status,
      },
    },
    status,
  )
}
