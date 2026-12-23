import { expect, test } from 'bun:test'
import { _internal, FreeIndexTranslatePlugin, FreeHunyuanPlugin } from './index.mjs'
import {
  INDEX_TRANSLATE_BASE,
  INDEX_TRANSLATE_UA,
  PROVIDERS,
  PROVIDER_IDS,
  VIRTUAL_BASE,
  configModelsFor,
  modelIdsOf,
  openCodeModelsFor,
} from './lib/catalog.mjs'
import { prepareBody } from './lib/engines/index-translate.mjs'
import { resetStateForTest } from './lib/hunyuan/protocol.mjs'

// The host calls each exported plugin function with its input and options;
// tests need neither. directory: null keeps the hunyuan anonymous identity in
// memory (no file writes).
const indexHooks = await FreeIndexTranslatePlugin({ directory: null })
const hunyuanHooks = await FreeHunyuanPlugin({ directory: null })

const INDEX_PID = 'free-index-translate'
const HUNYUAN_PID = 'free-hunyuan'
const INDEX_IDS = modelIdsOf(INDEX_PID)
const HUNYUAN_IDS = modelIdsOf(HUNYUAN_PID)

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

const chat = (model, messages, extra = {}) => JSON.stringify({ model, messages, ...extra })

const loaderOf = (hooks) => hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))

test('one package exports one plugin per engine, each a separate provider group', () => {
  expect(typeof FreeIndexTranslatePlugin).toBe('function')
  expect(typeof FreeHunyuanPlugin).toBe('function')
  expect(PROVIDER_IDS).toEqual([INDEX_PID, HUNYUAN_PID])
  expect(PROVIDERS[INDEX_PID].name).toBe('Index-Translate')
  expect(PROVIDERS[HUNYUAN_PID].name).toBe('Hunyuan Translate')
  expect(INDEX_IDS.length).toBe(7)
  expect(HUNYUAN_IDS).toEqual(['hunyuan-mt', 'hunyuan-translate-pro', 'hunyuan-chat'])
})

test('each provider declares only its own models, without overwriting a configured one', async () => {
  const cfg = {}
  await indexHooks.config(cfg)
  await hunyuanHooks.config(cfg)

  const index = cfg.provider[INDEX_PID]
  expect(index.name).toBe('Index-Translate')
  expect(index.npm).toBe('@ai-sdk/openai-compatible')
  expect(index.api).toBe(VIRTUAL_BASE)
  expect(Object.keys(index.models).sort()).toEqual([...INDEX_IDS].sort())
  expect(index.models['hunyuan-mt']).toBeUndefined()
  expect(index.models['Index-Translate-9B'].free).toBe(true)
  expect(index.models['Index-Translate-35B-A3B'].modalities.input).toContain('image')

  const hunyuan = cfg.provider[HUNYUAN_PID]
  expect(hunyuan.name).toBe('Hunyuan Translate')
  expect(Object.keys(hunyuan.models).sort()).toEqual([...HUNYUAN_IDS].sort())
  expect(hunyuan.models['Index-Translate-9B']).toBeUndefined()
  expect(hunyuan.models['hunyuan-mt'].tool_call).toBe(false)

  const kept = { provider: { [INDEX_PID]: { name: 'Mine' } } }
  await indexHooks.config(kept)
  expect(kept.provider[INDEX_PID].name).toBe('Mine')
})

test('each provider offers an API-key sign-in that needs no real key, under its own id', () => {
  for (const hooks of [indexHooks, hunyuanHooks]) {
    const methods = hooks.auth.methods.map((m) => m.type)
    expect(methods).toContain('api')
    expect(hooks.auth.methods[0].label).toContain('无需真实 Key')
    expect(typeof hooks.auth.loader).toBe('function')
  }
  expect(indexHooks.auth.provider).toBe(INDEX_PID)
  expect(hunyuanHooks.auth.provider).toBe(HUNYUAN_PID)
  expect(indexHooks.provider.id).toBe(INDEX_PID)
  expect(hunyuanHooks.provider.id).toBe(HUNYUAN_PID)
})

test('the loader hands back the local dispatcher under the virtual base URL', async () => {
  for (const hooks of [indexHooks, hunyuanHooks]) {
    const loaded = await loaderOf(hooks)
    expect(loaded.baseURL).toBe(VIRTUAL_BASE)
    expect(typeof loaded.fetch).toBe('function')
    // Not signed in yet: the host gets an empty loader result.
    expect(await hooks.auth.loader(async () => null)).toEqual({})
  }
})

test('usage reports the right free engine and never invents quota windows', async () => {
  const idx = await indexHooks.auth.usage(async () => ({ type: 'api', key: 'free' }))
  expect(idx.plan).toContain('Index-Translate')
  expect(idx.note).toContain('Index-Translate')
  expect(idx.windows).toEqual([])

  const hy = await hunyuanHooks.auth.usage(async () => ({ type: 'api', key: 'free' }))
  expect(hy.plan).toContain('Hunyuan Translate')
  expect(hy.note).toContain('混元')
  expect(hy.windows).toEqual([])

  const anon = await indexHooks.auth.usage(async () => null)
  expect(anon.error).toBeTruthy()
})

test('provider.models answers OpenCode-shaped models for the provider only', async () => {
  const index = await indexHooks.provider.models({ models: {} }, { auth: { type: 'api', key: 'free' } })
  expect(Object.keys(index).sort()).toEqual([...INDEX_IDS].sort())
  expect(index['hunyuan-mt']).toBeUndefined()

  const hunyuan = await hunyuanHooks.provider.models({ models: {} }, { auth: { type: 'api', key: 'free' } })
  expect(Object.keys(hunyuan).sort()).toEqual([...HUNYUAN_IDS].sort())
  expect(hunyuan['Index-Translate-9B']).toBeUndefined()

  for (const [id, m] of Object.entries({ ...index, ...hunyuan })) {
    expect(m.id).toBe(id)
    expect(m.api).toEqual({ id, npm: '@ai-sdk/openai-compatible', url: VIRTUAL_BASE })
    expect(m.cost.input).toBe(0)
    expect(m.free).toBe(true)
    expect(m.capabilities.output).toEqual({ text: true })
    expect(m.capabilities.toolcall).toBe(false)
  }
  expect(index['Index-Translate-35B-A3B'].capabilities.input.image).toBe(true)
  expect(index['Index-Translate-35B-A3B'].capabilities.attachment).toBe(true)
  expect(hunyuan['hunyuan-mt'].capabilities.input).toEqual({ text: true })
  expect(hunyuan['hunyuan-mt'].capabilities.attachment).toBe(false)
})

test('configModelsFor and openCodeModelsFor return fresh objects each call', () => {
  const a = configModelsFor(INDEX_PID)
  const b = configModelsFor(INDEX_PID)
  expect(a).not.toBe(b)
  expect(a['Index-Translate-9B']).not.toBe(b['Index-Translate-9B'])
  const c = openCodeModelsFor(HUNYUAN_PID)
  expect(c['hunyuan-chat'].limit).toEqual({ context: 4000, output: 16384 })
  // Separate groups never share model maps.
  expect(Object.keys(configModelsFor(INDEX_PID))).not.toContain('hunyuan-chat')
  expect(Object.keys(openCodeModelsFor(HUNYUAN_PID))).not.toContain('Index-Translate-9B')
})

test('GET /models lists only that provider catalog and nothing else', async () => {
  const idx = await (await loaderOf(indexHooks)).fetch(`${VIRTUAL_BASE}/models`, { method: 'GET' })
  expect(idx.status).toBe(200)
  const idxJson = await idx.json()
  expect(idxJson.object).toBe('list')
  expect(idxJson.data.map((m) => m.id).sort()).toEqual([...INDEX_IDS].sort())
  expect(idxJson.data.every((m) => m.owned_by === INDEX_PID)).toBe(true)

  const hy = await (await loaderOf(hunyuanHooks)).fetch(`${VIRTUAL_BASE}/models`, { method: 'GET' })
  const hyJson = await hy.json()
  expect(hyJson.data.map((m) => m.id).sort()).toEqual([...HUNYUAN_IDS].sort())
  expect(hyJson.data.every((m) => m.owned_by === HUNYUAN_PID)).toBe(true)
})

test('a model of another group is unknown to this provider (400 naming its own models)', async () => {
  const idxLoader = await loaderOf(indexHooks)
  const res = await idxLoader.fetch(`${VIRTUAL_BASE}/chat/completions`, {
    method: 'POST',
    body: chat('hunyuan-mt', [{ role: 'user', content: 'hi' }]),
  })
  expect(res.status).toBe(400)
  const json = await res.json()
  expect(json.error.message).toContain('unknown model "hunyuan-mt" for Index-Translate')
  expect(json.error.message).toContain('Index-Translate-9B')
  expect(json.error.message).not.toContain('hunyuan-chat')

  const hyLoader = await loaderOf(hunyuanHooks)
  const res2 = await hyLoader.fetch(`${VIRTUAL_BASE}/chat/completions`, {
    method: 'POST',
    body: chat('Index-Translate-9B', [{ role: 'user', content: 'hi' }]),
  })
  expect(res2.status).toBe(400)
  const json2 = await res2.json()
  expect(json2.error.message).toContain('unknown model "Index-Translate-9B" for Hunyuan Translate')
  expect(json2.error.message).toContain('hunyuan-mt')
})

test('a malformed body is a 400, and other paths are 404', async () => {
  const loaded = await loaderOf(indexHooks)
  const bad = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, { method: 'POST', body: 'not json' })
  expect(bad.status).toBe(400)
  const missing = await loaded.fetch(`${VIRTUAL_BASE}/embeddings`, { method: 'POST', body: '{}' })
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
  const loaded = await loaderOf(indexHooks)
  const seen = []
  await withMockFetch(
    async (url, init) => {
      seen.push({ url, init, headers: new Headers(init?.headers), body: JSON.parse(init?.body) })
      return new Response('upstream-body', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    async () => {
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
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
  const loaded = await loaderOf(hunyuanHooks)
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
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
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
  const loaded = await loaderOf(hunyuanHooks)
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
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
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
  const loaded = await loaderOf(hunyuanHooks)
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
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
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
  const loaded = await loaderOf(hunyuanHooks)
  let called = false
  await withMockFetch(
    async () => {
      called = true
      return new Response('{}')
    },
    async () => {
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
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
  const loaded = await loaderOf(hunyuanHooks)
  await withMockFetch(
    async (url) => {
      if (url.endsWith('/api/login/anon')) return Response.json({ userId: 'u_test', token: 'tok_test' })
      return new Response('rate limited', { status: 429 })
    },
    async () => {
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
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
  const loaded = await loaderOf(indexHooks)
  await withMockFetch(
    async () => {
      throw new Error('offline')
    },
    async () => {
      const res = await loaded.fetch(`${VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('Index-Translate-2B', [{ role: 'user', content: 'hi' }]),
      })
      expect(res.status).toBe(502)
      expect((await res.json()).error.message).toContain('offline')
    },
  )
})

test('_internal exposes the provider groups for tests without exporting helpers as plugins', () => {
  expect(_internal.PROVIDER_IDS).toEqual([INDEX_PID, HUNYUAN_PID])
  expect(Object.keys(_internal.PROVIDERS)).toEqual([INDEX_PID, HUNYUAN_PID])
  expect(_internal.modelIdsOf(HUNYUAN_PID)).toContain('hunyuan-chat')
})
