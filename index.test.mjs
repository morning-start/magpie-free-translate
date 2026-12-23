import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('offers a keyless one-click sign-in that stores a placeholder key', async () => {
  expect(hooks.auth.provider).toBe(_internal.PROVIDER)
  const method = hooks.auth.methods[0]
  expect(method.type).toBe('api')
  expect(method.keyless).toBe(true)
  expect(method.label).toContain('无需填写 Key')
  expect(await method.authorize({})).toEqual({ type: 'success', key: 'free' })
  expect(typeof hooks.auth.loader).toBe('function')
})

test('fresh install seeds the placeholder account automatically, without a sign-in click', async () => {
  resetStateForTest()
  const dir = mkdtempSync(join(tmpdir(), 'free-translate-'))
  const calls = []
  const client = { auth: { set: async (opts) => { calls.push(opts) } } }
  try {
    // no plugin-auth.json yet: loading the plugin stores the placeholder account
    const fresh = await FreeTranslatePlugin({ directory: dir, client })
    expect(typeof fresh.config).toBe('function')
    expect(calls).toEqual([{ path: { id: 'free-translate' }, body: { type: 'api', key: 'free' } }])
    // an existing account (including a second account) is never overwritten
    writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({
      'free-translate#abc': { type: 'api', key: 'mine' },
    }))
    await FreeTranslatePlugin({ directory: dir, client })
    expect(calls).toHaveLength(1)
    // account under the provider id itself is left alone too
    writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({
      'free-translate': { type: 'oauth', refresh: 'x' },
    }))
    await FreeTranslatePlugin({ directory: dir, client })
    expect(calls).toHaveLength(1)
    // a host that refuses auth writes still loads the plugin (keyless login remains)
    rmSync(join(dir, 'plugin-auth.json'))
    const failing = { auth: { set: async () => { throw new Error('readonly') } } }
    const plugin = await FreeTranslatePlugin({ directory: dir, client: failing })
    expect(typeof plugin.auth.loader).toBe('function')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    resetStateForTest()
  }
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

test('an unknown model is a 404 that names the available ones', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
    method: 'POST',
    body: chat('gpt-4o', [{ role: 'user', content: 'hi' }]),
  })
  expect(res.status).toBe(404)
  const json = await res.json()
  expect(json.error.message).toContain('unknown model "gpt-4o"')
  expect(json.error.message).toContain('hunyuan-mt')
  expect(json.error.message).toContain('Index-Translate-9B')
  expect(json.error.type).toBe('invalid_request_error')
  expect(json.error.param).toBe('model')
  expect(json.error.code).toBe('model_not_found')
})

test('a malformed body is a 400, and other paths are 404', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const bad = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, { method: 'POST', body: 'not json' })
  expect(bad.status).toBe(400)
  const missing = await loaded.fetch(`${_internal.VIRTUAL_BASE}/embeddings`, { method: 'POST', body: '{}' })
  expect(missing.status).toBe(404)
  const missingJson = await missing.json()
  // OpenAI error objects always carry all four fields.
  expect(missingJson.error).toEqual({
    message: missingJson.error.message,
    type: 'invalid_request_error',
    param: null,
    code: null,
  })
  // Only exact endpoint suffixes are routed, not any path that happens to contain them.
  const nearMiss = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions/extra`, {
    method: 'POST',
    body: '{}',
  })
  expect(nearMiss.status).toBe(404)
})

test('requests are validated like OpenAI chat completions', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const post = (body) =>
    loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, { method: 'POST', body: JSON.stringify(body) })

  const noMessages = await post({ model: 'Index-Translate-9B' })
  expect(noMessages.status).toBe(400)
  const noMessagesJson = await noMessages.json()
  expect(noMessagesJson.error.param).toBe('messages')
  expect(noMessagesJson.error.code).toBe('invalid_request_error')

  const emptyMessages = await post({ model: 'Index-Translate-9B', messages: [] })
  expect(emptyMessages.status).toBe(400)

  const noModel = await post({ messages: [{ role: 'user', content: 'hi' }] })
  expect(noModel.status).toBe(400)
  expect((await noModel.json()).error.param).toBe('model')

  const badStream = await post({
    model: 'Index-Translate-9B',
    messages: [{ role: 'user', content: 'hi' }],
    stream: 'yes',
  })
  expect(badStream.status).toBe(400)
  expect((await badStream.json()).error.param).toBe('stream')

  const nonObject = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
    method: 'POST',
    body: '[]',
  })
  expect(nonObject.status).toBe(400)

  const wrongModelsMethod = await loaded.fetch(`${_internal.VIRTUAL_BASE}/models`, { method: 'POST' })
  expect(wrongModelsMethod.status).toBe(405)
})

test('a blank placeholder key does not activate the provider', async () => {
  expect(await hooks.auth.loader(async () => ({ type: 'api', key: '' }))).toEqual({})
  expect(await hooks.auth.loader(async () => ({ type: 'api', key: '   ' }))).toEqual({})
  const usage = await hooks.auth.usage(async () => ({ type: 'api', key: '' }))
  expect(usage.error).toBeTruthy()
  expect(usage.windows).toEqual([])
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

test('Index-Translate upstream 401/403 keep the placeholder account signed in', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'placeholder-key' }))
  for (const status of [401, 403]) {
    await withMockFetch(
      async () => new Response(`upstream ${status}`, { status }),
      async () => {
        const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
          method: 'POST',
          body: chat('Index-Translate-9B', [{ role: 'user', content: 'hi' }]),
        })
        expect(res.status).toBe(status)
        expect(res.headers.get('x-magpie-sign-in')).toBe('kept')
        expect(await res.text()).toBe(`upstream ${status}`)
      },
    )
  }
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
        body: chat('hunyuan-translate-pro', [{ role: 'user', content: '翻译成英语：你好' }], {
          stream: true,
          stream_options: { include_usage: true },
        }),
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

test('hunyuan streams usage only when stream_options.include_usage is requested', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  await withMockFetch(
    async (url) => {
      if (url.endsWith('/api/login/anon')) return Response.json({ userId: 'u_test', token: 'tok_test' })
      if (url.endsWith('/api/v1/translate')) {
        return Response.json({ translated_text: 'Hello', detected_language: { code: 'zh' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-mt', [{ role: 'user', content: '翻译成英语：你好' }], { stream: true }),
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text.trim().endsWith('data: [DONE]')).toBe(true)
      const chunks = text
        .split('\n\n')
        .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map((l) => JSON.parse(l.slice(6)))
      // Without include_usage: only the role chunk and the content chunk, sharing id/created.
      expect(chunks).toHaveLength(2)
      expect(chunks.every((c) => c.id === chunks[0].id && c.created === chunks[0].created)).toBe(true)
      expect(chunks.some((c) => 'usage' in c)).toBe(false)
      expect(chunks[1].choices[0].delta.content).toBe('Hello')
      expect(chunks[1].choices[0].finish_reason).toBe('stop')
    },
  )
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

test('hunyuan requests honor the caller abort signal', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  const controller = new AbortController()
  let upstreamSignal = null
  await withMockFetch(
    async (url, init) => {
      if (url.endsWith('/api/login/anon')) return Response.json({ userId: 'u_test', token: 'tok_test' })
      upstreamSignal = init.signal ?? null
      controller.abort()
      throw new DOMException('The operation was aborted.', 'AbortError')
    },
    async () => {
      await expect(
        loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
          method: 'POST',
          signal: controller.signal,
          body: chat('hunyuan-mt', [{ role: 'user', content: '翻译成英语：你好' }]),
        }),
      ).rejects.toThrow()
    },
  )
  expect(upstreamSignal?.aborted).toBe(true)
})

test('hunyuan turns a rejected anonymous session into a 502 with a readable message', async () => {
  resetStateForTest()
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: 'free' }))
  let logins = 0
  let translates = 0
  await withMockFetch(
    async (url) => {
      if (url.endsWith('/api/login/anon')) {
        logins += 1
        return Response.json({ userId: 'u_test', token: 'tok_test' })
      }
      translates += 1
      return new Response('nope', { status: 401 })
    },
    async () => {
      const res = await loaded.fetch(`${_internal.VIRTUAL_BASE}/chat/completions`, {
        method: 'POST',
        body: chat('hunyuan-mt', [{ role: 'user', content: '翻译成英语：你好' }]),
      })
      expect(res.status).toBe(502)
      const json = await res.json()
      expect(json.error.type).toBe('upstream_error')
      expect(json.error.message).toContain('anonymous session')
      expect(json.error.message).toContain('401')
    },
  )
  expect(logins).toBe(2)
  expect(translates).toBe(2)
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

test('magpie.icon is the self-contained data URI of icon.svg', () => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  const svgBytes = readFileSync(new URL('./icon.svg', import.meta.url))
  const expected = `data:image/svg+xml;base64,${svgBytes.toString('base64')}`
  expect(pkg.magpie.icon).toBe(expected)
  // the host carries icons <= 1.5 MB whose URI starts with https:// or data:image/
  expect(pkg.magpie.icon.length).toBeLessThanOrEqual(3 << 19)
  expect(pkg.magpie.icon.startsWith('data:image/svg+xml;base64,')).toBe(true)
  expect(pkg.files).toContain('icon.svg')
  // the SVG is well-formed and self-contained: no external references or scripts
  const svg = svgBytes.toString('utf8')
  expect(svg.startsWith('<svg')).toBe(true)
  expect(svg).not.toContain('<script')
  expect(svg).not.toContain('href="http')
})
