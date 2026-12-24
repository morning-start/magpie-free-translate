// Gateway discovery and OpenAI-compatible calls for the translation page.
// Adapted from aqiu817/magpie-translate (Apache-2.0), src/gateway.mjs.
// The page itself never sees the gateway address or key: this module runs in
// the plugin host's local companion service.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_GATEWAY = 'http://127.0.0.1:3425'

function readPortFrom(file, out) {
  try {
    if (!existsSync(file)) return
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const p = Number(j && (j.port ?? j.gatewayPort ?? j.listen))
    if (Number.isFinite(p) && p > 0 && p < 65536) out.push('http://127.0.0.1:' + p)
  } catch {
    // Missing or unreadable settings: try the next candidate.
  }
}

export function gatewayCandidates(opts = {}) {
  const out = []
  const push = (value) => {
    if (!value) return
    const s = String(value).trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(s) || out.includes(s)) return
    out.push(s)
  }
  const explicit = String(opts.gatewayUrl || '').trim()
  if (explicit) {
    push(explicit)
    if (out.length) return out
  }
  const addr = process.env.MAGPIE_ADDR
  if (addr && /^[\w.\-]+:\d+$/.test(addr)) push('http://' + addr)
  const cfgDirs = []
  if (process.env.MAGPIE_CONFIG_DIR) cfgDirs.push(process.env.MAGPIE_CONFIG_DIR)
  if (process.env.XDG_CONFIG_HOME) cfgDirs.push(join(process.env.XDG_CONFIG_HOME, 'magpie'))
  cfgDirs.push(join(homedir(), '.config', 'magpie'))
  for (const dir of cfgDirs) readPortFrom(join(dir, 'settings.json'), out)
  push(DEFAULT_GATEWAY)
  return out
}

let keyCache
export function resolveKey(opts = {}) {
  const explicit = String(opts.gatewayKey || '').trim()
  if (explicit) return explicit
  if (keyCache !== undefined) return keyCache
  keyCache = process.env.MAGPIE_API_KEY || process.env.MAGPIE_GATEWAY_KEY || ''
  if (!keyCache) {
    try {
      const dir = process.env.XDG_CONFIG_HOME
        ? join(process.env.XDG_CONFIG_HOME, 'magpie')
        : join(homedir(), '.config', 'magpie')
      const file = join(dir, 'caller-keys.json')
      if (existsSync(file)) {
        const list = JSON.parse(readFileSync(file, 'utf8'))
        const arr = Array.isArray(list) ? list : []
        const hit = arr.find((k) => k && k.secret && k.name) || arr.find((k) => k && k.secret)
        if (hit && hit.secret) keyCache = String(hit.secret)
      }
    } catch {
      // No caller key available: desktop gateways normally do not need one.
    }
  }
  return keyCache
}

function headers(opts = {}, extra) {
  const h = { 'content-type': 'application/json', ...(extra || {}) }
  const key = resolveKey(opts)
  if (key) h.authorization = 'Bearer ' + key
  return h
}

let picked = { at: 0, url: '', key: '' }

export function _resetCache() {
  keyCache = undefined
  picked = { at: 0, url: '', key: '' }
}

export async function resolveGateway(opts = {}) {
  const key = String(opts.gatewayKey || '') + '|' + String(opts.gatewayUrl || '')
  if (picked.url && picked.key === key && Date.now() - picked.at < 60e3) return picked.url
  const f = opts.fetchImpl || fetch
  const candidates = gatewayCandidates(opts)
  for (const url of candidates) {
    try {
      const res = await f(url + '/v1/models', {
        headers: headers(opts),
        signal: AbortSignal.timeout(2000),
      })
      if (res.ok) {
        picked = { at: Date.now(), url, key }
        return url
      }
    } catch {
      // Try the next candidate.
    }
  }
  return candidates[0] || DEFAULT_GATEWAY
}

// A chat completion request. stream=true (default) returns the raw Response
// for the caller to read as SSE; stream=false returns the JSON response.
export async function chatCompletions(body, { signal, stream = true, fetchImpl } = {}, opts = {}) {
  const base = await resolveGateway({ ...opts, fetchImpl })
  const f = fetchImpl || fetch
  return f(base + '/v1/chat/completions', {
    method: 'POST',
    headers: headers(opts),
    body: JSON.stringify({ ...body, stream }),
    signal,
  })
}

// Parse SSE `data:` lines into JSON values; [DONE], comments and blank lines
// are skipped. A half line is ignored, as the reference implementation does.
export async function* sseChunks(res) {
  if (!res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let i
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).replace(/\r$/, '')
        buffer = buffer.slice(i + 1)
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          yield JSON.parse(data)
        } catch {
          // Partial or malformed data line: skip it.
        }
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Already released.
    }
  }
}

function normalizeModel(m) {
  const id = String((m && m.id) || '')
  if (!id) return null
  const label = String((m && (m.display_name || m.magpie_label || m.name)) || id)
  return { id, label }
}

export async function listModels(opts = {}) {
  const base = await resolveGateway(opts)
  const f = opts.fetchImpl || fetch
  const res = await f(base + '/v1/models', { headers: headers(opts) })
  if (!res.ok) throw new Error('magpie ' + res.status + ' · ' + (await res.text()).slice(0, 200))
  const body = await res.json()
  const list = Array.isArray(body && body.data) ? body.data : Array.isArray(body) ? body : []
  return list.map(normalizeModel).filter(Boolean)
}
