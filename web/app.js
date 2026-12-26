// Free Translate page client. Served by the plugin's local companion service;
// all model traffic goes through /api/* there, never directly to the gateway.

const DEFAULT_MODEL = 'free-translate/hunyuan-translate-pro'
const TOKEN = document.querySelector('meta[name="ft-token"]')?.content || ''
const TOKEN_HEADER = 'x-magpie-free-translate-token'
const LANG_OPTIONS = [
  ['zh-CN', '简体中文'],
  ['zh-TW', '繁體中文'],
  ['en', 'English'],
  ['ja', '日本語'],
  ['ko', '한국어'],
  ['fr', 'Français'],
  ['de', 'Deutsch'],
  ['es', 'Español'],
  ['ru', 'Русский'],
  ['pt', 'Português'],
  ['it', 'Italiano'],
  ['ar', 'العربية'],
  ['th', 'ไทย'],
  ['vi', 'Tiếng Việt'],
]
const HISTORY_KEY = 'free-translate-page-history-v1'
const PREFS_KEY = 'free-translate-page-prefs-v1'

const $ = (selector) => document.querySelector(selector)
const els = {
  targetLang: $('#targetLang'),
  model: $('#model'),
  source: $('#source'),
  output: $('#output'),
  charCount: $('#charCount'),
  resultModel: $('#resultModel'),
  translateBtn: $('#translateBtn'),
  copyBtn: $('#copyBtn'),
  clearBtn: $('#clearBtn'),
  historyBtn: $('#historyBtn'),
  historyPanel: $('#historyPanel'),
  historyList: $('#historyList'),
  clearHistoryBtn: $('#clearHistoryBtn'),
  closeHistoryBtn: $('#closeHistoryBtn'),
  status: $('#status'),
  statusWrap: $('.status'),
}

const state = {
  busy: false,
  controller: null,
  output: '',
  errorText: '',
  finished: false,
  history: [],
  models: [],
  defaultModel: DEFAULT_MODEL,
  defaultTarget: 'zh-CN',
  prefs: {},
}

// ---------- theme from the magpie window ----------

function applyTheme() {
  const params = new URLSearchParams(location.search)
  const theme = params.get('theme')
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset.theme = theme
  } else if (window.matchMedia) {
    document.documentElement.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  const lang = params.get('lang')
  if (lang) document.documentElement.lang = lang
  const tokens = params.get('tokens')
  if (tokens) {
    try {
      const binary = atob(tokens)
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
      const parsed = JSON.parse(new TextDecoder().decode(bytes))
      for (const [name, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && value.trim()) {
          document.documentElement.style.setProperty(name.startsWith('--') ? name : `--${name}`, value.trim())
        }
      }
    } catch {
      // Broken window tokens: keep the built-in light/dark palette.
    }
  }
}

// ---------- small helpers ----------

function shortModel(id) {
  return String(id || '').replace(/^free-translate\//, '')
}

function setStatus(text, kind = 'ok') {
  if (els.status) els.status.textContent = text
  if (!els.statusWrap) return
  els.statusWrap.classList.toggle('busy', kind === 'busy')
  els.statusWrap.classList.toggle('err', kind === 'err')
}

function updateCharCount() {
  els.charCount.textContent = `${els.source.value.length} 字`
}

function loadPrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    state.prefs = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    state.prefs = {}
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ targetLang: els.targetLang.value, model: els.model.value }))
  } catch {
    // Storage is optional.
  }
}

function loadHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')
    state.history = Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.source === 'string' && typeof item.output === 'string').slice(0, 20)
      : []
  } catch {
    state.history = []
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, 20)))
  } catch {
    // Storage is optional.
  }
}

// ---------- models and languages ----------

function fillLanguages() {
  els.targetLang.replaceChildren()
  for (const [code, label] of LANG_OPTIONS) {
    const option = document.createElement('option')
    option.value = code
    option.textContent = label
    els.targetLang.append(option)
  }
  const wanted = [state.prefs.targetLang, state.defaultTarget, 'zh-CN'].find((code) =>
    LANG_OPTIONS.some(([value]) => value === code),
  )
  els.targetLang.value = wanted
}

function fillModels() {
  els.model.replaceChildren()
  const models = state.models.length ? state.models : [{ id: DEFAULT_MODEL, label: 'Hunyuan Translate (LLM)' }]
  for (const model of models) {
    const option = document.createElement('option')
    option.value = model.id
    const tail = shortModel(model.id)
    option.textContent = model.label && model.label !== model.id ? `${model.label} · ${tail}` : tail
    option.title = model.id
    els.model.append(option)
  }
  const ids = new Set(models.map((model) => model.id))
  const wanted = [state.prefs.model, state.defaultModel, DEFAULT_MODEL].find((id) => ids.has(id))
  if (wanted) {
    els.model.value = wanted
  } else {
    const option = document.createElement('option')
    option.value = DEFAULT_MODEL
    option.textContent = shortModel(DEFAULT_MODEL)
    els.model.append(option)
    els.model.value = DEFAULT_MODEL
  }
}

async function loadModels() {
  try {
    // Relative URLs keep the page working both when opened directly at
    // 127.0.0.1:3491/ and when magpie web proxies it under its own path.
    const res = await fetch('api/models', { headers: { [TOKEN_HEADER]: TOKEN } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    state.models = Array.isArray(data.models) ? data.models : []
    state.defaultModel = typeof data.defaultModel === 'string' ? data.defaultModel : DEFAULT_MODEL
    state.defaultTarget = typeof data.targetLang === 'string' ? data.targetLang : 'zh-CN'
  } catch {
    state.models = [{ id: DEFAULT_MODEL, label: 'Hunyuan Translate (LLM)' }]
    state.defaultModel = DEFAULT_MODEL
    state.defaultTarget = 'zh-CN'
  }
  fillModels()
  savePrefs()
}

// ---------- rendering ----------

function renderOutput() {
  const output = els.output
  output.replaceChildren()
  output.classList.toggle('streaming', state.busy)
  if (state.output) {
    output.append(document.createTextNode(state.output))
  } else if (state.busy) {
    const placeholder = document.createElement('div')
    placeholder.className = 'empty'
    placeholder.textContent = '正在翻译…'
    output.append(placeholder)
  } else {
    const placeholder = document.createElement('div')
    placeholder.className = 'empty'
    placeholder.textContent = '译文会显示在这里'
    output.append(placeholder)
  }
  if (state.errorText) {
    const line = document.createElement('span')
    line.className = 'error-line'
    line.textContent = state.errorText
    output.append(line)
  }
  output.scrollTop = output.scrollHeight
}

function renderHistory() {
  els.historyList.replaceChildren()
  if (!state.history.length) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = '还没有翻译记录'
    els.historyList.append(empty)
    return
  }
  for (const [index, item] of state.history.entries()) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'history-item'
    button.dataset.index = String(index)

    const text = document.createElement('span')
    text.className = 'hi-text'
    text.textContent = item.source
    const meta = document.createElement('span')
    meta.className = 'hi-meta'
    const model = document.createElement('span')
    model.textContent = shortModel(item.model)
    const when = document.createElement('span')
    try {
      when.textContent = new Date(item.at || Date.now()).toLocaleString([], {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    } catch {
      when.textContent = ''
    }
    meta.append(model, when)
    button.append(text, meta)
    button.addEventListener('click', () => restoreHistory(index))
    els.historyList.append(button)
  }
}

function restoreHistory(index) {
  const item = state.history[index]
  if (!item || state.busy) return
  els.source.value = item.source
  updateCharCount()
  state.output = item.output
  state.errorText = ''
  state.finished = true
  if (item.targetLang && LANG_OPTIONS.some(([code]) => code === item.targetLang)) els.targetLang.value = item.targetLang
  if (item.model && [...els.model.options].some((option) => option.value === item.model)) els.model.value = item.model
  els.resultModel.textContent = shortModel(item.model)
  renderOutput()
  savePrefs()
  els.historyPanel.hidden = true
  els.historyBtn.setAttribute('aria-expanded', 'false')
  setStatus('已从历史恢复')
}

// ---------- translation ----------

function handleEvent(event) {
  if (!event || typeof event !== 'object') return
  if (event.start) {
    els.resultModel.textContent = shortModel(event.model || els.model.value)
  }
  if (typeof event.delta === 'string' && event.delta) {
    state.output += event.delta
    renderOutput()
  }
  if (event.progress) {
    setStatus(`正在翻译 ${event.progress}…`, 'busy')
  }
  if (typeof event.error === 'string' && event.error) {
    state.errorText = event.error
    renderOutput()
  }
  if (event.done) {
    state.finished = true
  }
}

function stopTranslation() {
  if (state.controller) state.controller.abort()
}

async function translate() {
  if (state.busy) {
    stopTranslation()
    return
  }
  const text = els.source.value
  if (!text.trim()) {
    els.source.focus()
    setStatus('请输入要翻译的文本', 'err')
    return
  }

  state.busy = true
  state.controller = new AbortController()
  state.output = ''
  state.errorText = ''
  state.finished = false
  els.translateBtn.textContent = '停止'
  els.translateBtn.classList.add('stop')
  els.translateBtn.title = '停止翻译 (Esc)'
  els.resultModel.textContent = shortModel(els.model.value)
  setStatus('正在连接模型…', 'busy')
  renderOutput()
  savePrefs()

  let saved = false
  try {
    const res = await fetch('api/translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: TOKEN },
      body: JSON.stringify({
        text,
        targetLang: els.targetLang.value,
        model: els.model.value,
      }),
      signal: state.controller.signal,
    })
    if (!res.ok || !res.body) {
      const raw = await res.text().catch(() => '')
      let message = raw
      try {
        message = JSON.parse(raw)?.error?.message || raw
      } catch {
        // Plain text error.
      }
      throw new Error(message || `HTTP ${res.status}`)
    }

    setStatus('正在翻译…', 'busy')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let dataLines = []
    const flush = () => {
      if (!dataLines.length) return
      const payload = dataLines.join('\n')
      dataLines = []
      try {
        handleEvent(JSON.parse(payload))
      } catch {
        // Ignore a malformed SSE event.
      }
    }
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (!line) {
          flush()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
    }
    if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).trimStart())
    flush()

    if (state.finished) {
      if (state.errorText) setStatus('翻译完成，但部分内容失败', 'err')
      else setStatus(state.output ? '翻译完成' : '模型没有返回内容', state.output ? 'ok' : 'err')
    } else {
      setStatus('连接已结束', state.errorText ? 'err' : 'ok')
    }

    if (state.output.trim()) {
      const item = {
        source: text,
        output: state.output,
        targetLang: els.targetLang.value,
        model: els.model.value,
        at: Date.now(),
      }
      state.history = [
        item,
        ...state.history.filter(
          (old) => !(old.source === item.source && old.targetLang === item.targetLang && old.model === item.model),
        ),
      ].slice(0, 20)
      saveHistory()
      if (!els.historyPanel.hidden) renderHistory()
      saved = true
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      setStatus('已停止', state.output ? 'ok' : 'err')
    } else {
      state.errorText = String((err && err.message) || err)
      setStatus('翻译失败', 'err')
      renderOutput()
    }
  } finally {
    state.busy = false
    state.controller = null
    els.translateBtn.textContent = '翻译'
    els.translateBtn.classList.remove('stop')
    els.translateBtn.title = '翻译 (Ctrl / ⌘ + Enter)'
    els.output.classList.remove('streaming')
    if (saved) renderOutput()
    else renderOutput()
  }
}

// ---------- copy, clear, history panel ----------

async function copyOutput() {
  if (!state.output) {
    setStatus('还没有译文', 'err')
    return
  }
  try {
    await navigator.clipboard.writeText(state.output)
    setStatus('译文已复制')
    return
  } catch {
    // Fall through to the selection fallback.
  }
  try {
    const helper = document.createElement('textarea')
    helper.value = state.output
    helper.style.position = 'fixed'
    helper.style.opacity = '0'
    document.body.append(helper)
    helper.select()
    document.execCommand('copy')
    helper.remove()
    setStatus('译文已复制')
  } catch {
    setStatus('复制失败，请手动选择译文', 'err')
  }
}

function clearAll() {
  if (state.busy) stopTranslation()
  els.source.value = ''
  updateCharCount()
  state.output = ''
  state.errorText = ''
  state.finished = false
  els.resultModel.textContent = ''
  renderOutput()
  els.source.focus()
  setStatus('已清空')
}

function toggleHistory(force) {
  const next = typeof force === 'boolean' ? force : els.historyPanel.hidden
  els.historyPanel.hidden = !next
  els.historyBtn.setAttribute('aria-expanded', String(next))
  if (next) renderHistory()
}

function clearHistory() {
  state.history = []
  saveHistory()
  renderHistory()
  setStatus('历史已清空')
}

// ---------- boot ----------

async function init() {
  applyTheme()
  loadPrefs()
  loadHistory()
  fillLanguages()
  updateCharCount()
  renderOutput()
  renderHistory()
  els.translateBtn.title = '翻译 (Ctrl / ⌘ + Enter)'

  els.translateBtn.addEventListener('click', translate)
  els.copyBtn.addEventListener('click', copyOutput)
  els.clearBtn.addEventListener('click', clearAll)
  els.source.addEventListener('input', updateCharCount)
  els.source.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      translate()
    }
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.busy) stopTranslation()
  })
  els.targetLang.addEventListener('change', savePrefs)
  els.model.addEventListener('change', savePrefs)
  els.historyBtn.addEventListener('click', () => toggleHistory())
  els.closeHistoryBtn.addEventListener('click', () => toggleHistory(false))
  els.clearHistoryBtn.addEventListener('click', clearHistory)

  await loadModels()
  updateCharCount()
  renderOutput()
  setStatus('就绪')
}

void init()
