// Local companion service for the Free Translate page.
//
// magpie page sandboxes cannot use the network (connect-src 'none'), so the
// real translation UI is served from this local HTTP server instead. The
// sidebar page (page/index.html) only redirects here. The browser never sees
// the gateway key; the service talks to magpie's own gateway with the default
// model `free-translate/hunyuan-translate-pro`.
//
// Security mirrors aqiu817/magpie-translate (Apache-2.0):
// - binds 127.0.0.1 only; Host must be this service's own loopback host;
// - every /api request except /api/ping carries a per-process random token
//   injected into the page HTML (timingSafeEqual), so other local pages can't
//   drive it through the user's browser;
// - Origin, when present, must match the Host; no cross-origin CORS headers.

import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATALOG, MODEL_IDS, PROVIDER } from './catalog.mjs'
import { chatCompletions, listModels, sseChunks } from './page-gateway.mjs'
import { isTargetLang, splitForTranslation, translationSystemPrompt, translationUserWrap } from './page-prompt.mjs'

export const DEFAULT_PAGE_PORT = 3491
export const PAGE_MODEL = `${PROVIDER}/hunyuan-translate-pro`
export const PAGE_TOKEN_HEADER = 'x-magpie-free-translate-token'

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web')
const MAX_TEXT = 50000
const MAX_BODY = 2 * 1024 * 1024
const JSON_TYPE = 'application/json; charset=utf-8'

function normalizedModel(value) {
  if (typeof value !== 'string' || !value.startsWith(PROVIDER + '/')) return null
  const id = value.slice(PROVIDER.length + 1)
  if (!Object.hasOwn(CATALOG, id)) return null
  return `${PROVIDER}/${id}`
}

export function normalizePageOptions(options) {
  const o = options && typeof options === 'object' ? options : {}
  const text = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback)
  const port = Number(o.pagePort)
  const targetLang = text(o.targetLang, 'zh-CN')
  return {
    pagePort: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_PAGE_PORT,
    pageModel: normalizedModel(text(o.pageModel, PAGE_MODEL)) || PAGE_MODEL,
    targetLang: isTargetLang(targetLang) ? targetLang : 'zh-CN',
    gatewayUrl: text(o.gatewayUrl, ''),
    gatewayKey: text(o.gatewayKey, ''),
  }
}

function json(res, status, value) {
  if (res.writableEnded) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': JSON_TYPE,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function tokenOK(provided, expected) {
  const got = Buffer.from(String(provided || ''))
  const want = Buffer.from(expected)
  return got.length === want.length && timingSafeEqual(got, want)
}

function originAllowed(origin, host) {
  if (origin === undefined || origin === 'null') return true
  try {
    return new URL(origin).host.toLowerCase() === String(host || '').toLowerCase()
  } catch {
    return false
  }
}

// The page runs in magpie's sandboxed iframe ("sandbox allow-scripts"), so
// its origin is opaque: every fetch is cross-origin with `Origin: null` and
// browsers send a preflight first for the token header / JSON content type.
// Echo only "null" or this service's own origin; the per-process token stays
// the real guard.
function applyCors(req, res, host) {
  const origin = req.headers.origin
  if (origin === undefined) return
  let allow = null
  if (origin === 'null') allow = 'null'
  else {
    try {
      if (new URL(origin).host.toLowerCase() === host) allow = origin
    } catch {
      // Malformed Origin: leave CORS headers off (the request is refused anyway).
    }
  }
  if (!allow) return
  res.setHeader('access-control-allow-origin', allow)
  res.setHeader('access-control-allow-headers', `content-type, ${PAGE_TOKEN_HEADER}`)
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  res.setHeader('vary', 'Origin')
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('request body is too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error('request body must be a JSON object'), { status: 400 }))
      }
    })
    req.on('error', (err) => reject(Object.assign(err, { status: 400 })))
  })
}

function staticModels() {
  return MODEL_IDS.map((id) => ({ id: `${PROVIDER}/${id}`, label: CATALOG[id]?.name || id }))
}

function withDefault(models, defaultModel) {
  const byId = new Map(models.map((m) => [m.id, m]))
  if (!byId.has(defaultModel)) {
    const raw = defaultModel.slice(PROVIDER.length + 1)
    byId.set(defaultModel, { id: defaultModel, label: CATALOG[raw]?.name || raw })
  }
  return [byId.get(defaultModel), ...[...byId.values()].filter((m) => m.id !== defaultModel)]
}

function staticFile(name) {
  try {
    return readFileSync(join(WEB_DIR, name), 'utf8')
  } catch {
    return null
  }
}

const STATIC = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/favicon.ico': { file: 'icon.svg', type: 'image/svg+xml' },
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

// The document is framed by magpie's window, whose origin is NOT this
// service's origin: http://wails.localhost on Windows (WebView2) and
// wails://localhost on macOS/Linux. `frame-ancestors 'self'` alone made the
// window refuse the frame ("127.0.0.1 refused to connect"), so the magpie
// window origins are named. The local HTTP origins cover magpie web, which
// proxies this service on its own address. The sandboxed frame also has an
// opaque origin, where WebKit does not match 'self': spell the loopback
// sources out for the directives the page actually needs.
const LOCAL_SOURCES = 'http://127.0.0.1:* http://localhost:* http://[::1]:*'
const HTML_CSP = [
  `default-src 'self' ${LOCAL_SOURCES}`,
  `script-src 'self' ${LOCAL_SOURCES}`,
  `style-src 'self' 'unsafe-inline' ${LOCAL_SOURCES}`,
  `img-src 'self' data: ${LOCAL_SOURCES}`,
  `connect-src 'self' ${LOCAL_SOURCES}`,
  "base-uri 'none'",
  "form-action 'none'",
  `frame-ancestors 'self' wails: http://wails.localhost http://wails.localhost:* ${LOCAL_SOURCES}`,
].join('; ')

function sendStatic(req, res, pathname, token) {
  const entry = STATIC[pathname]
  if (!entry) return false
  let body = staticFile(entry.file)
  if (body === null) {
    json(res, 500, { error: { message: `page asset is missing: ${entry.file}` } })
    return true
  }
  if (entry.file === 'index.html') {
    body = body.replace('__FT_PAGE_TOKEN__', token)
  }
  const headers = { 'content-type': entry.type, ...SECURITY_HEADERS }
  if (entry.type.startsWith('text/html')) headers['content-security-policy'] = HTML_CSP
  res.writeHead(200, headers)
  res.end(req.method === 'HEAD' ? undefined : body)
  return true
}

// ---- translation stream -------------------------------------------------------

function abortGuard(req, res) {
  const abort = new AbortController()
  let closed = false
  const onClose = () => {
    if (res.writableEnded) return
    closed = true
    abort.abort()
  }
  req.on('aborted', onClose)
  res.on('close', onClose)
  return { signal: abort.signal, isClosed: () => closed }
}

async function translate(req, res, options) {
  let input
  try {
    input = await readJson(req)
  } catch (err) {
    return json(res, err.status || 400, { error: { message: String(err.message || err) } })
  }

  const text = typeof input.text === 'string' ? input.text : ''
  if (!text.trim()) return json(res, 400, { error: { message: 'text must not be empty' } })
  if (text.length > MAX_TEXT) {
    return json(res, 413, { error: { message: `text is too long (max ${MAX_TEXT} characters)` } })
  }
  const targetLang = input.targetLang === undefined ? options.targetLang : input.targetLang
  if (!isTargetLang(targetLang)) return json(res, 400, { error: { message: 'unsupported targetLang' } })
  const model = input.model === undefined ? options.pageModel : normalizedModel(input.model)
  if (!model) return json(res, 400, { error: { message: 'model must be one of the free-translate models' } })

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()

  const guard = abortGuard(req, res)
  const send = (value) => {
    if (guard.isClosed() || res.writableEnded) return
    try {
      res.write(`data: ${JSON.stringify(value)}\n\n`)
    } catch {
      // The browser went away; the close handler aborts upstream work.
    }
  }

  const segments = splitForTranslation(text, 4000)
  const proseTotal = segments.filter((s) => s.type === 'text').length
  let proseDone = 0
  send({ start: true, model })

  for (const seg of segments) {
    if (guard.isClosed()) break
    if (seg.type === 'code') {
      // Fenced code is data, not prose: pass it through untouched and never
      // spend a model call on it.
      for (let i = 0; i < seg.content.length && !guard.isClosed(); i += 1200) {
        send({ delta: seg.content.slice(i, i + 1200) })
      }
      continue
    }
    proseDone++
    if (proseTotal > 1) send({ progress: `${proseDone}/${proseTotal}` })

    let upstream
    try {
      upstream = await chatCompletions(
        {
          model,
          messages: [
            { role: 'system', content: translationSystemPrompt(targetLang) },
            { role: 'user', content: translationUserWrap(seg.content, targetLang) },
          ],
          max_tokens: Math.min(16384, Math.max(2048, Math.ceil(seg.content.length * 2))),
        },
        { stream: true, signal: guard.signal },
        options,
      )
      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '')
        send({ delta: seg.content })
        send({ error: `上游返回 ${upstream.status}：${detail.slice(0, 300)}` })
        continue
      }
      for await (const chunk of sseChunks(upstream)) {
        if (guard.isClosed()) break
        const choice = chunk && chunk.choices && chunk.choices[0]
        const piece = choice && choice.delta && choice.delta.content
        if (typeof piece === 'string' && piece) send({ delta: piece })
        if (choice && choice.finish_reason) break
      }
    } catch (err) {
      if (guard.isClosed()) break
      // Fail open for this segment: never silently drop user content.
      send({ delta: seg.content })
      send({ error: String((err && err.message) || err) })
    } finally {
      try {
        const pending = upstream && upstream.body && typeof upstream.body.cancel === 'function' ? upstream.body.cancel() : null
        if (pending && typeof pending.catch === 'function') await pending.catch(() => {})
      } catch {
        // Already consumed or closed.
      }
    }
  }

  if (!guard.isClosed()) {
    send({ done: true })
    res.end()
  }
}

// ---- HTTP server --------------------------------------------------------------

function createServer(options, token, state) {
  return http.createServer((req, res) => {
    void (async () => {
      const host = String(req.headers.host || '').toLowerCase()
      const port = state.port
      const ownHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
      if (!ownHosts.has(host)) return json(res, 403, { error: { message: 'host not allowed' } })
      if (!originAllowed(req.headers.origin, host)) {
        return json(res, 403, { error: { message: 'origin not allowed' } })
      }
      applyCors(req, res, host)

      const url = new URL(req.url || '/', `http://${host}`)
      const pathname = url.pathname
      const method = String(req.method || 'GET').toUpperCase()

      // CORS preflight (from the sandboxed frame, Origin: null): it carries no
      // token header and must be answered before the token check.
      if (method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      if (method === 'GET' || method === 'HEAD') {
        if (sendStatic(req, res, pathname, token)) return
      }

      if (pathname === '/api/ping' && method === 'GET') {
        return json(res, 200, { app: 'free-translate-page', ok: true })
      }

      if (pathname.startsWith('/api/')) {
        if (!tokenOK(req.headers[PAGE_TOKEN_HEADER], token)) {
          return json(res, 401, { error: { message: 'missing or invalid page token' } })
        }
        if (pathname === '/api/models' && method === 'GET') {
          let models = []
          try {
            const listed = await listModels(options)
            models = listed.filter((m) => normalizedModel(m.id)).map((m) => ({ id: m.id, label: m.label || m.id }))
          } catch {
            // Gateway not reachable: still offer the static catalogue.
          }
          if (!models.length) models = staticModels()
          return json(res, 200, {
            models: withDefault(models, options.pageModel),
            defaultModel: options.pageModel,
            targetLang: options.targetLang,
          })
        }
        if (pathname === '/api/translate' && method === 'POST') return translate(req, res, options)
        return json(res, 404, { error: { message: `no such endpoint: ${method} ${pathname}` } })
      }

      return json(res, 404, { error: { message: `not found: ${method} ${pathname}` } })
    })().catch((err) => {
      if (!res.headersSent) json(res, 500, { error: { message: String((err && err.message) || err) } })
      else if (!res.writableEnded) res.end()
    })
  })
}

/**
 * Start the companion HTTP service on 127.0.0.1 (called by the plugin host's
 * `FreeTranslatePageServer` hook).
 *
 * A plugin-host restart can overlap: the old host still holds the port for a
 * moment while the new host loads this module. Giving up on EADDRINUSE would
 * leave no service once the old host exits (the page would keep saying
 * "127.0.0.1 refused connection"). So a busy port resolves immediately with
 * `retrying: true` and the service keeps trying until it can bind; the host's
 * load is never blocked by the old host's shutdown.
 *
 * @param {Record<string, any>} [rawOptions]
 */
export function startPageServer(rawOptions = {}) {
  const options = normalizePageOptions(rawOptions)
  const token = randomBytes(32).toString('hex')
  const state = { port: options.pagePort }
  let active = null
  let retryTimer = null
  let stopped = false
  let resolved = false
  let finishStart = null

  const started = new Promise((resolve) => {
    finishStart = resolve
  })

  const close = () =>
    new Promise((done) => {
      stopped = true
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      const server = active
      active = null
      if (!server) {
        done()
        return
      }
      server.close(() => done())
      server.closeAllConnections?.()
    })

  const settle = (info) => {
    if (resolved) return
    resolved = true
    finishStart({ ...info, options, close })
  }

  const bind = () => {
    if (stopped) return
    const server = createServer(options, token, state)
    active = server
    server.once('error', (err) => {
      if (active !== server) return
      if (err && err.code === 'EADDRINUSE') {
        active = null
        if (!resolved) {
          console.error(
            `[free-translate] page service: 127.0.0.1:${options.pagePort} is busy (an older host may still be exiting); retrying`,
          )
          settle({ listening: false, retrying: true, port: options.pagePort })
        }
        retryTimer = setTimeout(() => {
          retryTimer = null
          bind()
        }, 300)
        return
      }
      settle({ listening: false, port: options.pagePort, error: err })
    })
    server.listen(options.pagePort, '127.0.0.1', () => {
      const addr = server.address()
      state.port = typeof addr === 'object' && addr ? addr.port : options.pagePort
      console.log(`[free-translate] page service ready: http://127.0.0.1:${state.port}`)
      settle({ listening: true, port: state.port })
    })
  }

  bind()
  return started
}
