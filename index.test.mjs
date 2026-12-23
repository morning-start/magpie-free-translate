import { expect, test } from 'bun:test'
import { _internal, FreeTranslatePlugin } from './index.mjs'
import {
  INDEX_TRANSLATE_BASE,
  INDEX_TRANSLATE_UA,
  MODEL_IDS,
  configModels,
  openCodeModels,
} from './lib/catalog.mjs'
import { prepareBody } from './lib/engines/index-translate.mjs'
import { resetStateForTest } from './lib/hunyuan/protocol.mjs'

// The host calls a plugin with its input and options; tests need neither.
// directory: null keeps the hunyuan anonymous identity in memory (no file writes).
const hooks = await FreeTranslatePlugin({ directory: null })

/** Run fn with globalThis.fetch replaced by handler; always restores it. */
async function withMockFetch(handler, fn) {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => handler(String(input), init)
  try {
    return await fn()
  } finally {
    globalThis.fetch = realFetch
  }
}

const chat = (model, messages, extra = {}) =>
  JSON.stringify({ model, messages, ...extra })

test('declares one provider with every catalog model, without overwriting a configured one', async () => {
  const cfg = {}
  await hooks.config(cfg)
  const provider = cfg.provider[_internal.PROVIDER]
  expect(provider.name).toBe('Free Translate')
  expect(provider.npm).toBe('@ai-sdk/openai-compatible')
  expect(provider.api).toBe(_internal.VIRTUAL_BASE)
  expect(Object.keys(provider.models).sort()).toEqual([...MODEL_IDS].sort())
  expect(provider.models['Index-Translate-9B'].free).toBe(true)
  expect(provider.models['Index-Translate-35B-A3B'].modalities.input).toContain('image')
  expect(provider.models['hunyuan-mt'].tool_call).toBe(false)

  const kept = { provider: { [_internal.PROVIDER]: { name: 'Mine' } } }
  await hooks.config(kept)
  expect(kept.provider[_internal.PROVIDER].name).toBe('Mine')
})

test('offers an API-key sign-in that needs no real key', async () => {
  expect(hooks.auth.provider).toBe(_internal.PROVIDER)
  const methods = hooks.auth.methods.map((m) => m.type)
  expect(methods).toContain('api')
  expect(hooks.auth.methods[0].label).toContain('无需真实 Key')
  expect(typeof hooks.auth.loader).toBe('function')
})

test('the loader hands back the local dispatcher under the virtual base URL', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  expect(loaded.baseURL).toBe(_internal.VIRTUAL_BASE)
  expect(typeof loaded.fetch).toBe('function')
  // Not signed in yet: the host gets an empty loader result.
  expect(await hooks.auth.loader(async () => null)).toEqual({})
})

test('usage reports the aggregated engines and never invents quota windows', async () => {
  const usage = await hooks.auth.usage(async () => ({ type: 'api', key: 'free' }))
  expect(usage.plan).toContain('Free Translate')
  expect(usage.windows).toEqual([])
  expect(usage.note).toContain('Index-Translate')
  expect(usage.note).toContain('混元')
  const anon = await hooks.auth.usage(async () => null)
  expect(anon.error).toBeTruthy()
})

test('provider.models answers OpenCode-shaped models for every engine', async () => {
  const models = await hooks.provider.models({ models: {} }, { auth: { type: 'api', key: 'free' } })
  expect(Object.keys(models).sort()).toEqual([...MODEL_IDS].sort())
  for (const [id, m] of Object.entries(models)) {
    expect(m.id).toBe(id)
    expect(m.api).toEqual({ id, npm: '@ai-sdk/openai-compatible', url: _internal.VIRTUAL_BASE })
    expect(m.cost.input).toBe(0)
    expect(m.free).toBe(true)
    expect(m.capabilities.output).toEqual({ text: true })
    expect(m.capabilities.toolcall).toBe(false)
  }
  expect(models['Index-Translate-35B-A3B'].capabilities.input.image).toBe(true)
  expect(models['Index-Translate-35B-A3B'].capabilities.attachment).toBe(true)
  expect(models['hunyuan-mt'].capabilities.input).toEqual({ text: true })
  expect(models['hunyuan-mt'].capabilities.attachment).toBe(false)
})

test('configModels and openCodeModels are fresh objects each call', () => {
  const a = configModels()
  const b = configModels()
  expect(a).not.toBe(b)
  expect(a['hunyuan-mt']).not.toBe(b['hunyuan-mt'])
  const c = openCodeModels()
  expect(c['hunyuan-chat'].limit).toEqual({ context: 4000, output: 16384 })
})

test('GET /models lists every catalog model and nothing else', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/models`, { method: 'GET' })
  expect(res.status).toBe(200)
  const json = await res.json()
  expect(json.object).toBe('list')
  expect(json.data.map((m) => m.id).sort()).toEqual([...MODEL_IDS].sort())
})

test('an unknown model is a 400 that names the available ones', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
    method: 'POST',
    body: chat('gpt-4o', [{ role: 'user', content: 'hi' }]),
  })
  expect(res.status).toBe(400)
  const json = await res.json()
  expect(json.error.message).toContain('unknown model "gpt-4o"')
  expect(json.error.message).toContain('hunyuan-mt')
  expect(json.error.message).toContain('Index-Translate-9B')
})

test('a malformed body is a 400, and other paths are 404', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const bad = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, { method: 'POST', body: 'not json' })
  expect(bad.status).toBe(400)
  const missing = await loaded.fetch(`${_internal.VIRTUAL_BASE}/embeddings`, { method: 'POST', body: '{}' })
  expect(missing.status).toBe(404)
})

test('prepareBody strips unsupported fields and pins decoding settings', () => {
  const out = JSON.parse(
    prepareBody(
      JSON.stringify({
        model: 'Index-Translate-9B',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function' }],
        tool_choice: 'auto',
        parallel_tool_calls: true,
        response_format: { type: 'json_object' },
        stream: true,
        temperature: 0.7,
      }),
    ),
  )
  expect(out.tools).toBeUndefined()
  expect(out.tool_choice).toBeUndefined()
  expect(out.parallel_tool_calls).toBeUndefined()
  expect(out.response_format).toBeUndefined()
  expect(out.stream).toBe(true)
  expect(out.temperature).toBe(0.7) // an explicit temperature is kept
  expect(out.chat_template_kwargs).toEqual({ enable_thinking: false })
  // Non-JSON bodies pass through untouched.
  expect(prepareBody('not json')).toBe('not json')
  // Default temperature is 0.
  expect(JSON.parse(prepareBody(JSON.stringify({ model: 'x', messages: [] }))).temperature).toBe(0)
})

test('Index-Translate models pass through to the bilibili upstream with shaped requests', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'placeholder-key' }))
  const seen = []
  await withMockFetch(
    async (url, init) => {
      seen.push({ url, init, headers: new Headers(init?.headers), body: JSON.parse(init?.body) })
      return new Response('upstream-body', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer placeholder-key', origin: 'https://evil.example', accept: 'text/event-stream' },
        body: chat('Index-Translate-9B', [{ role: 'user', content: '你好' }], {
          stream: true,
          tools: [{ type: 'function', function: { name: 'x' } }],
        }),
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('upstream-body') // response (incl. SSE) returned untouched
    },
  )
  expect(seen).toHaveLength(1)
  expect(seen[0].url).toBe(`${INDEX_TRANSLATE_BASE}/chat/completions`)
  expect(seen[0].body.model).toBe('Index-Translate-9B')
  expect(seen[0].body.stream).toBe(true)
  expect(seen[0].body.tools).toBeUndefined()
  expect(seen[0].body.chat_template_kwargs).toEqual({ enable_thinking: false })
  expect(seen[0].body.temperature).toBe(0)
  expect(seen[0].headers.get('user-agent')).toBe(INDEX_TRANSLATE_UA)
  // The placeholder login key is never sent to bilibili.
  expect(seen[0].headers.get('authorization')).toBeNull()
  expect(seen[0].headers.get('origin')).toBeNull()
})

test('hunyuan-mt translates through the anonymous protocol and returns an OpenAI completion', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const calls = []
  await withMockFetch(
    async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, body, headers: new Headers(init.headers) })
      if (url.endsWith('/api/login/anon')) {
        return Response.json({ userId: 'u_test', token: 'tok_test', isAnon: true })
      }
      if (url.endsWith('/api/v1/translate')) {
        return Response.json({ translated_text: 'Hello', detected_language: { code: 'zh' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-mt', [{ role: 'user', content: 'Translate to English:\n你好' }]),
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.object).toBe('chat.completion')
      expect(json.model).toBe('hunyuan-mt')
      expect(json.choices[0].message).toEqual({ role: 'assistant', content: 'Hello' })
      expect(json.choices[0].finish_reason).toBe('stop')
      expect(json.usage.total_tokens).toBeGreaterThan(0)
    },
  )
  expect(calls).toHaveLength(2)
  expect(calls[0].url).toBe('https://translate.hunyuan.tencent.com/api/login/anon')
  expect(calls[0].body.deviceId).toBeTruthy()
  expect(calls[1].url).toBe('https://translate.hunyuan.tencent.com/api/v1/translate')
  expect(calls[1].headers.get('x-token')).toBe('tok_test')
  expect(calls[1].headers.get('x-id')).toBe('u_test')
  expect(calls[1].body).toMatchObject({
    source_text: '你好',
    source_language: 'auto',
    target_language: 'en',
    scene: 'web_auto',
    stream: false,
    content_type: 'text',
  })
})

test('hunyuan streaming wraps the finished translation as OpenAI SSE chunks', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const seen = []
  await withMockFetch(
    async (url, init) => {
      if (url.endsWith('/api/login/anon')) return Response.json({ userId: 'u_test', token: 'tok_test' })
      if (url.endsWith('/api/v1/translate')) {
        seen.push(JSON.parse(init.body))
        // The LLM lane speaks SSE: delta.content pieces then [DONE].
        const events = [
          { choices: [], detected_language: { code: 'zh' } },
          { choices: [{ delta: { content: 'Hel' } }] },
          { choices: [{ delta: { content: 'lo' } }] },
        ]
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-translate-pro', [{ role: 'user', content: '翻译成英语：你好' }], { stream: true }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const text = await res.text()
      const chunks = text
        .split('\n\n')
        .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map((l) => JSON.parse(l.slice(6)))
      expect(chunks[0].object).toBe('chat.completion.chunk')
      expect(chunks[0].choices[0].delta.content).toBe('')
      expect(chunks[1].choices[0].delta.content).toBe('Hello')
      expect(chunks[1].choices[0].finish_reason).toBe('stop')
      expect(chunks.at(-1).usage.total_tokens).toBeGreaterThan(0)
      expect(text.trim().endsWith('data: [DONE]')).toBe(true)
    },
  )
  // hunyuan-translate-pro routes to the LLM (web_selection) engine, not MT.
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({
    source_text: '你好',
    target_language: 'en',
    scene: 'web_selection',
    source_language: 'auto',
  })
})

test('hunyuan-chat maps messages to the plugin/chat lane and collects the AG-UI answer', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const seen = []
  await withMockFetch(
    async (url, init) => {
      if (url.endsWith('/api/login/anon')) return Response.json({ userId: 'u_test', token: 'tok_test' })
      if (url.endsWith('/api/v1/plugin/chat')) {
        seen.push(JSON.parse(init.body))
        const events = [
          { type: 'RUN_STARTED' },
          { type: 'TEXT_MESSAGE_CONTENT', delta: 'Hel' },
          { type: 'TEXT_MESSAGE_CONTENT', delta: 'lo' },
          { type: 'RUN_FINISHED' },
        ]
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-chat', [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello!' },
          { role: 'user', content: 'Say hi again' },
        ]),
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.choices[0].message.content).toBe('Hello')
      expect(json.model).toBe('hunyuan-chat')
    },
  )
  expect(seen).toHaveLength(1)
  expect(seen[0].userPrompt).toContain('[System]')
  expect(seen[0].userPrompt).toContain('Be brief.')
  expect(seen[0].userPrompt).toContain('Say hi again')
  expect(seen[0].history).toEqual([{ type: 'chat', userPrompt: 'Hi', answer: 'Hello!' }])
})

test('hunyuan rejects image input explicitly instead of dropping it', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  let called = false
  await withMockFetch(
    async () => {
      called = true
      return new Response('{}')
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-mt', [
          { role: 'user', content: [{ type: 'text', text: 'translate this image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
        ]),
      })
      expect(res.status).toBe(400)
      expect((await res.json()).error.message).toContain('text-only')
    },
  )
  expect(called).toBe(false)
})

test('upstream throttling (429) is passed through so magpie can fail over', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  await withMockFetch(
    async (url) => {
      if (url.endsWith('/api/login/anon')) return Response.json({ userId: 'u_test', token: 'tok_test' })
      return new Response('rate limited', { status: 429 })
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-mt', [{ role: 'user', content: '翻译成英语：你好' }]),
      })
      expect(res.status).toBe(429)
      const json = await res.json()
      expect(json.error.message).toContain('429')
    },
  )
})

test('a network error in the Index-Translate upstream becomes a 502 JSON error', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  await withMockFetch(
    async () => {
      throw new Error('offline')
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('Index-Translate-2B', [{ role: 'user', content: 'hi' }]),
      })
      expect(res.status).toBe(502)
      expect((await res.json()).error.message).toContain('offline')
    },
  )
})
