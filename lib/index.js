/**
 * @dsh-external/dsh-vision-bridge — host half.
 *
 * A DSH profile bundle: when a session uses a model that cannot accept image
 * input (DeepSeek and friends), the native api-proxy admission would reject
 * image messages with "the current model does not support images". This plugin
 * instead:
 *
 *   1. patches `llm.resolveModelInfo` so bridged models (configurable
 *      provider[:model] patterns) admit image messages into the session;
 *   2. listens to `agent/pre-step` (the sanctioned message-rewrite channel):
 *      the image blocks are materialized into the session workspace
 *      (`.dsh-vision-bridge/`) and replaced with a `[图片桥接]` instruction
 *      that tells the model to call the configured vision tool (e.g.
 *      `vision_glance`, fuzzy-matched against the agent's real toolset) and
 *      answer from its analysis;
 *   3. registers a system-prompt rule (order 150) that forces the model to
 *      run the vision tool before answering;
 *   4. patches `llm.streamWithRegistration` — the dispatch funnel behind both
 *      `llm.stream` and the agent loop's prepared-call path — so historical
 *      image blocks (including ones nested inside tool results) are replaced
 *      with a placeholder before a text-only adapter serializes the
 *      conversation.
 *
 * Sessions whose agent preset matches `excludePresets` (default `minimal`,
 * the two-tool preset) are NOT bridged: their images are replaced with the
 * original "model does not support images" notice text.
 *
 * The browser talks to this plugin through a same-origin HTTP route
 * (`/_dsh/vision-bridge/api`). Configuration is persisted through the DSH
 * settings service (namespace `vision-bridge`).
 *
 * Cross-platform: image bytes are written via `ctx.shell` with base64 on
 * stdin — bash (`base64 -d`) on Linux/WSL, PowerShell (`[IO.File]`) on
 * native Windows. The shell flavor is auto-detected once.
 *
 * @module @dsh-external/dsh-vision-bridge
 */

import z from 'schemastery'

export const name = '@dsh-external/dsh-vision-bridge'

/** Hard dependencies; the plugin parks until the host composition provides them. */
export const inject = ['tools', 'attachments', 'shell', 'sandboxPolicy', 'agents', 'llm', 'systemPrompt', 'settings']

const NS = 'vision-bridge'
const API_ROUTE = '/_dsh/vision-bridge/api'

/** Settings schema with documented defaults. */
export const Config = z.object({
  enabled: z.boolean().default(true),
  visionTool: z.string().default('vision_glance'),
  toolQuery: z.string().default(''),
  bridgeModels: z.string().default('deepseek-official*,deepseek*'),
  excludePresets: z.string().default('minimal'),
})

const DEFAULT_CONFIG = {
  enabled: true,
  visionTool: 'vision_glance',
  toolQuery: '',
  bridgeModels: 'deepseek-official*,deepseek*',
  excludePresets: 'minimal',
}

const EXT_BY_MEDIA = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const isVisionName = (name) => /vision|visual|image|screenshot|ocr|photo|picture|pixel/i.test(String(name))
const isActivationTool = (name) => /(activate|bootstrap|toolkit)/i.test(String(name))
const hasImageContent = (content) =>
  Array.isArray(content) &&
  content.some(
    (block) =>
      (block && block.type === 'image') ||
      (block && block.type === 'tool-result' && hasImageContent(block.content)),
  )

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const patternToRegExp = (pattern) =>
  new RegExp('^' + String(pattern).split('*').map(escapeRegExp).join('.*') + '$', 'i')

const matchScore = (want, name) => {
  if (name === want) return 100
  if (name.startsWith(want)) return 80
  if (name.indexOf(want) >= 0) return 60
  const tokens = name.split(/[^a-z0-9]+/).filter(Boolean)
  if (tokens.some((token) => token.indexOf(want) === 0)) return 45
  if (tokens.some((token) => token.indexOf(want) >= 0)) return 35
  return -1
}

const bestMatch = (rawWant, names) => {
  const want = String(rawWant || '').trim().toLowerCase()
  if (!want) return null
  let best = null
  let bestScore = -1
  for (const name of names) {
    const score = matchScore(want, String(name).toLowerCase())
    if (score > bestScore) {
      bestScore = score
      best = name
    }
  }
  return bestScore > 0 ? best : null
}

const bytesToBase64 = (bytes) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  let i = 0
  const length = bytes.length
  while (i + 2 < length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + alphabet[n & 63]
    i += 3
  }
  if (i + 1 === length) {
    const n = bytes[i] << 16
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + '=='
  } else if (i + 2 === length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + '='
  }
  return out
}

// --- HTTP helpers (same shape as shipped DSH web routes) -------------------

function responseJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

function requestError(res, status, code, message) {
  responseJson(res, status, { ok: false, error: { code, message } })
}

/** Accept only same-origin POSTs so another site cannot change settings. */
function sameOriginPost(req) {
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) {
    return fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none'
  }
  const host = req.headers.host
  if (host === undefined) return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

async function readJson(req, maxBytes = 64 * 1024) {
  const contentType = (req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') throw new TypeError('Content-Type must be application/json')
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += part.length
    if (bytes > maxBytes) throw new RangeError(`request body exceeds ${maxBytes} bytes`)
    chunks.push(part)
  }
  if (chunks.length === 0) throw new TypeError('request body is empty')
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// --- Plugin body -----------------------------------------------------------

export async function apply(ctx, config = {}) {
  const settings = ctx.settings.register(NS, Config, { base: config, applies: 'live' })
  let cfg = settings.get()
  ctx.effect(() => settings.watch((next) => { cfg = next }), 'vision-bridge: settings watch')

  const { tools, attachments, shell, sandboxPolicy: policy, agents, llm, systemPrompt } = ctx

  let shellFlavor = null
  let flavorPromise = null
  let callSeq = 0

  const messageOf = (error) => (error instanceof Error ? error.message : String(error))

  const currentModelOf = (agent) => {
    try {
      const header =
        agent && agent.session && typeof agent.session.requestHeader === 'function'
          ? agent.session.requestHeader()
          : undefined
      if (header && header.config && header.config.provider && header.config.model) {
        return { provider: header.config.provider, model: header.config.model }
      }
    } catch (error) { /* fall through */ }
    const opts = (agent && agent.options) || {}
    return { provider: opts.provider || '', model: opts.model || '' }
  }

  const matchesBridge = (provider, model) => {
    if (!cfg.enabled) return false
    const tokens = String(cfg.bridgeModels || '').split(/[\s,;]+/).filter(Boolean)
    if (tokens.length === 0) return false
    const p = String(provider || '')
    const m = String(model || '')
    for (const token of tokens) {
      const colon = token.indexOf(':')
      const providerPattern = colon >= 0 ? token.slice(0, colon) : token
      const modelPattern = colon >= 0 ? token.slice(colon + 1) || '*' : '*'
      if (patternToRegExp(providerPattern).test(p) && patternToRegExp(modelPattern).test(m)) return true
    }
    return false
  }

  /**
   * Resolve the preset a session actually runs, mirroring DSH's own
   * `resolveSessionPreset` semantics: the newest `agent-preset/selected` event
   * wins, and the creation-time `header.agentPreset` is only the fallback.
   * The header is deep-frozen at creation, so reading it alone misclassifies
   * sessions that switched preset while blank (e.g. created under the
   * deployment default, then switched to cordis).
   */
  const resolveSessionPreset = (agent) => {
    try {
      const session = agent && agent.session
      if (!session) return undefined
      const events = session.events
      if (Array.isArray(events)) {
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]
          if (event && event.type === 'agent-preset/selected') {
            const selected = event.data && event.data.agentPreset
            if (typeof selected === 'string' && selected !== '') return selected
          }
        }
      }
      const header = session.header
      return header && typeof header.agentPreset === 'string' && header.agentPreset !== ''
        ? header.agentPreset
        : undefined
    } catch (error) {
      return undefined
    }
  }

  const isExcludedSession = (agent) => {
    const preset = resolveSessionPreset(agent)
    if (!preset) return false
    const tokens = String(cfg.excludePresets || '').split(/[\s,;]+/).filter(Boolean)
    return tokens.some((token) => patternToRegExp(token).test(preset))
  }

  const resolvedPolicy = (session) => {
    if (!policy || typeof policy.resolve !== 'function') return undefined
    try {
      return policy.resolve(session ? { session } : {})
    } catch (error) {
      return undefined
    }
  }

  const detectFlavor = () => {
    if (shellFlavor !== null) return Promise.resolve(shellFlavor)
    if (flavorPromise) return flavorPromise
    flavorPromise = (async () => {
      if (!shell) return 'bash'
      try {
        const sp = resolvedPolicy(undefined)
        const spec = shell.resolve({
          command: 'Write-Output __DSH_VB_PROBE__',
          timeoutMs: 5000,
          ...(sp ? { sandboxPolicy: sp } : {}),
        })
        const result = await shell.run(spec)
        const out = (result && result.stdout && result.stdout.text) || ''
        if (result.exitCode === 0 && out.indexOf('__DSH_VB_PROBE__') >= 0) {
          shellFlavor = 'pwsh'
          return shellFlavor
        }
      } catch (error) { /* try the backup probe */ }
      try {
        const subprocess = ctx.get('subprocess')
        if (subprocess && typeof subprocess.resolveExecutable === 'function') {
          const pwsh = await subprocess.resolveExecutable('pwsh')
          if (typeof pwsh === 'string' && pwsh !== '') {
            shellFlavor = 'pwsh'
            return shellFlavor
          }
        }
      } catch (error) { /* ignore */ }
      shellFlavor = 'bash'
      return shellFlavor
    })()
    return flavorPromise
  }

  // Enumerate the tools an agent really sees. As a composition plugin the
  // real tools service is reachable directly; cordisInspect remains a
  // fallback for deployments that also mount the dynamic Cordis runner.
  const agentToolSchemas = async (agent, signal) => {
    try {
      const schemas = tools.schemas(agent)
      if (Array.isArray(schemas)) {
        return schemas.filter((schema) => !isActivationTool(schema.name))
      }
    } catch (error) { /* fall through */ }
    try {
      const inspect = ctx.get('cordisInspect')
      if (inspect && typeof inspect.query === 'function') {
        const neverSignal = signal || { throwIfAborted() { /* never aborts */ } }
        const result = await inspect.query('host', 'Tool', 'listTools', {}, agent, neverSignal)
        if (result && Array.isArray(result.tools)) {
          return result.tools.filter((schema) => !isActivationTool(schema.name))
        }
      }
    } catch (error) { /* ignore */ }
    return []
  }

  const collectVisionTools = async () => {
    const seen = new Map()
    const push = (schema) => {
      if (!schema || typeof schema.name !== 'string') return
      if (!isVisionName(schema.name) || isActivationTool(schema.name) || seen.has(schema.name)) return
      seen.set(schema.name, {
        name: schema.name,
        description: typeof schema.description === 'string' ? schema.description : '',
      })
    }
    try {
      for (const schema of tools.schemas(undefined)) push(schema)
    } catch (error) { /* ignore */ }
    if (agents && typeof agents.list === 'function') {
      try {
        for (const agent of agents.list()) {
          try {
            for (const schema of await agentToolSchemas(agent)) push(schema)
          } catch (error) { /* ignore */ }
        }
      } catch (error) { /* ignore */ }
    }
    return Array.from(seen.values())
  }

  const resolveVisionTool = async (agent, signal) => {
    const schemas = await agentToolSchemas(agent, signal)
    const candidates = schemas.filter((schema) => isVisionName(schema.name))
    const want = String(cfg.visionTool || '').trim().toLowerCase()
    let best = null
    let bestScore = -1
    for (const schema of candidates) {
      const score = want ? matchScore(want, schema.name.toLowerCase()) : schema.name === 'vision_glance' ? 90 : 0
      if (score > bestScore) {
        bestScore = score
        best = schema
      }
    }
    if (best) return best
    return candidates.find((schema) => schema.name.indexOf('vision_') === 0) || null
  }

  const writeImageFile = async (data, ext, name, signal, session) => {
    if (!shell) throw new Error('shell service unavailable')
    const sp = resolvedPolicy(session)
    const workspaceRoot =
      (sp && typeof sp.workspaceRoot === 'string' && sp.workspaceRoot !== '' ? sp.workspaceRoot : null) ||
      (policy && policy.workspaceRoot ? policy.workspaceRoot : '')
    if (!workspaceRoot) throw new Error('workspace root unavailable')
    const safeName = String(name).replace(/\.[a-z0-9]+$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'image'
    const dir = workspaceRoot.replace(/[\\/]+$/, '') + '/.dsh-vision-bridge'
    const file = dir + '/' + safeName + '-' + Date.now() + '-' + (++callSeq) + '.' + ext
    const base64 = bytesToBase64(data)
    const flavor = await detectFlavor()
    const command =
      flavor === 'pwsh'
        ? "New-Item -ItemType Directory -Force -Path '" + dir +
          "' | Out-Null; $b = [Console]::In.ReadToEnd(); [IO.File]::WriteAllBytes('" + file +
          "', [Convert]::FromBase64String($b.Trim()))"
        : "mkdir -p '" + dir + "' && base64 -d > '" + file + "'"
    const spec = shell.resolve({
      command,
      stdin: base64,
      timeoutMs: 30000,
      signal,
      ...(sp ? { sandboxPolicy: sp } : {}),
    })
    const result = await shell.run(spec)
    if (!result || result.exitCode !== 0) {
      const detail =
        (result && result.stderr && result.stderr.text) ||
        (result && result.stdout && result.stdout.text) ||
        String(result && result.exitCode)
      throw new Error('write failed: ' + String(detail).slice(0, 200))
    }
    return file
  }

  const materializeImage = async (agent, block, signal) => {
    const attachment = block && block.attachment
    const label = (attachment && attachment.name) || '图片'
    const mediaType = attachment && attachment.mediaType
    const ext = EXT_BY_MEDIA[mediaType] || 'png'
    try {
      if (!attachments) {
        return { path: null, notice: '[📷 无法处理图片:附件服务不可用(vision-bridge)]' }
      }
      const stored = await attachments.readImage(attachment, signal)
      const path = await writeImageFile(stored.data, ext, label, signal, agent && agent.session)
      return { path, notice: null }
    } catch (error) {
      return { path: null, notice: '[📷 图片「' + label + '」落盘失败:' + messageOf(error) + ']' }
    }
  }

  const buildBridgeInstruction = (toolName, paths) => {
    const lines = ['[图片桥接] 用户发送的图片已保存到:']
    for (const path of paths) lines.push('  - ' + path)
    lines.push('请按系统提示中的 vision-bridge 规则,先调用 ' + toolName + ' 分析这些图片,再回答用户。')
    if (cfg.toolQuery) lines.push('分析时请附带提问:' + cfg.toolQuery)
    return { type: 'text', text: lines.join('\n') }
  }

  // --- system prompt rule: the model MUST run the vision tool first ---------
  try {
    const ruleText =
      '[vision-bridge] 当用户消息中出现 "[图片桥接]" 标记时,说明用户发送了图片,图片已保存为标记中列出的文件路径。' +
      '你必须在回答前调用标记指定的视觉工具(如 vision_glance)分析这些图片——把列出的路径原样传给工具的图片参数。' +
      '分析完成后,基于分析结果回答用户的原始提问;绝不要在没有调用视觉工具的情况下凭路径猜测图片内容。'
    systemPrompt.section({
      name: 'vision-bridge-protocol',
      order: 150,
      text: () => (cfg.enabled ? ruleText : ''),
    })
  } catch (error) { /* non-fatal */ }

  // --- snapshot for the settings page ---------------------------------------
  async function snapshot() {
    const visionTools = await collectVisionTools()
    const names = visionTools.map((item) => item.name)
    let current = null
    let currentPreset = null
    let sessionExcluded = false
    if (agents && typeof agents.list === 'function') {
      try {
        const first = agents.list()[0]
        if (first) {
          current = currentModelOf(first)
          currentPreset = resolveSessionPreset(first)
          sessionExcluded = !!currentPreset && isExcludedSession(first)
        }
      } catch (error) { /* ignore */ }
    }
    let presets = []
    try {
      const agentPresets = ctx.get('agentPresets')
      if (agentPresets && typeof agentPresets.list === 'function') {
        const list = await agentPresets.list()
        if (Array.isArray(list)) {
          presets = list.map((item) => ({
            id: String(item.id || ''),
            name: typeof item.name === 'string' && item.name ? item.name : String(item.id || ''),
          }))
        }
      }
    } catch (error) { /* ignore */ }
    return {
      config: { ...cfg },
      defaults: { ...DEFAULT_CONFIG },
      visionTools,
      presets,
      resolvedTool: bestMatch(cfg.visionTool, names),
      platform: await detectFlavor(),
      currentModel: current,
      bridgeActive: current ? matchesBridge(current.provider, current.model) : false,
      currentPreset,
      sessionExcluded,
    }
  }

  async function handle(req, res) {
    if (req.method === 'GET') {
      try {
        responseJson(res, 200, { ok: true, value: await snapshot() })
      } catch (error) {
        ctx.logger.warn('vision-bridge snapshot failed: %s', messageOf(error))
        requestError(res, 500, 'snapshot-failed', messageOf(error))
      }
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      requestError(res, 405, 'method-not-allowed', 'Use GET or POST')
      return
    }
    if (!sameOriginPost(req)) {
      requestError(res, 403, 'origin-rejected', 'The request must originate from this DSH Web application')
      return
    }
    let parsed
    try {
      parsed = await readJson(req)
    } catch (error) {
      requestError(res, error instanceof RangeError ? 413 : 400, 'invalid-request', messageOf(error))
      return
    }
    try {
      const action = parsed && parsed.action
      if (action === 'set') {
        const patch = parsed.patch && typeof parsed.patch === 'object' ? parsed.patch : {}
        // settings here is the registration handle from ctx.settings.register:
        // its update/replace already bind the namespace and take the patch only.
        await settings.update(patch)
        responseJson(res, 200, { ok: true, value: await snapshot() })
        return
      }
      if (action === 'reset') {
        await settings.replace({})
        responseJson(res, 200, { ok: true, value: await snapshot() })
        return
      }
      requestError(res, 400, 'invalid-request', 'unknown action')
    } catch (error) {
      ctx.logger.warn('vision-bridge action failed: %s', messageOf(error))
      requestError(res, 500, 'action-failed', messageOf(error))
    }
  }

  // The web route is optional: the plugin still loads in profiles without a
  // web server (only the Settings UI would be unreachable there).
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: API_ROUTE,
        handler: (req, res) => handle(req, res),
      })
      return dispose
    }, 'vision-bridge: web route')
  })

  // --- 1) admission: bridged models look image-capable ----------------------
  if (llm && typeof llm.resolveModelInfo === 'function') {
    // bind: the extracted method is called bare below, so `this` must stay the
    // service instance (the dynamic-plugin sandbox proxy did this implicitly;
    // the real service does not).
    const original = llm.resolveModelInfo.bind(llm)
    const patched = async (provider, model, signal) => {
      const info = await original(provider, model, signal)
      try {
        if (matchesBridge(provider, model)) {
          const modalities = info && Array.isArray(info.inputModalities) ? info.inputModalities : []
          if (modalities.indexOf('image') < 0) {
            return Object.assign({}, info, { inputModalities: modalities.concat(['image']) })
          }
        }
      } catch (error) { /* keep the real answer */ }
      return info
    }
    llm.resolveModelInfo = patched
    ctx.effect(() => () => {
      if (llm.resolveModelInfo === patched) llm.resolveModelInfo = original
    })
  }

  // --- 2) history: strip image blocks before the adapter serializes ---------
  if (llm && typeof llm.streamWithRegistration === 'function') {
    /**
     * Recursively replace image blocks with a text placeholder at ANY depth.
     * The DeepSeek adapter rejects images nested inside tool-result blocks too
     * (`contentHasImage` recurses), and `agent/pre-step` does not run for every
     * step — a mid-turn tool result (e.g. `read_image`) can introduce an image
     * block that only this safety net sees.
     *
     * The patch sits on `llm.streamWithRegistration` rather than `llm.stream`
     * because that method is the dispatch funnel: `llm.stream()` forwards to it,
     * and the agent loop's normal path (`prepareCall(...).stream(request)`)
     * calls it directly, bypassing `llm.stream` entirely.
     */
    const stripImagesDeep = (blocks) => {
      if (!Array.isArray(blocks)) return blocks
      let changed = false
      const out = []
      for (const block of blocks) {
        if (!block || typeof block !== 'object') {
          out.push(block)
          continue
        }
        if (block.type === 'image') {
          changed = true
          out.push({ type: 'text', text: '[图片附件:当前模型不支持图片,已由 vision-bridge 省略]' })
          continue
        }
        if (block.type === 'tool-result' && Array.isArray(block.content)) {
          const inner = stripImagesDeep(block.content)
          if (inner !== block.content) {
            changed = true
            out.push(Object.assign({}, block, { content: inner }))
          } else {
            out.push(block)
          }
          continue
        }
        out.push(block)
      }
      return changed ? out : blocks
    }
    const originalStreamWithRegistration = llm.streamWithRegistration.bind(llm)
    const patchedStreamWithRegistration = (options, prepared) => {
      try {
        if (cfg.enabled && options && Array.isArray(options.messages) && matchesBridge(options.provider, options.model)) {
          const messages = options.messages.map((message) => {
            if (!hasImageContent(message && message.content)) return message
            return Object.assign({}, message, { content: stripImagesDeep(message.content) })
          })
          const changed = messages.some((message, index) => message !== options.messages[index])
          if (changed) options = Object.assign({}, options, { messages })
        }
      } catch (error) { /* never break a model call */ }
      return originalStreamWithRegistration(options, prepared)
    }
    llm.streamWithRegistration = patchedStreamWithRegistration
    ctx.effect(() => () => {
      if (llm.streamWithRegistration === patchedStreamWithRegistration) llm.streamWithRegistration = originalStreamWithRegistration
    })
  }

  // --- 3) current step: materialize + inject the vision-tool instruction ----
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    const agent = payload && payload.agent
    const signal = payload && payload.signal
    if (!agent || !cfg.enabled) return decision
    const model = currentModelOf(agent)
    if (!matchesBridge(model.provider, model.model)) return decision
    // Excluded presets (e.g. minimal): restore the "no image support" notice.
    if (isExcludedSession(agent)) {
      let excludedChanged = false
      const excludedMessages = []
      for (const message of decision.messages) {
        if (!message || !hasImageContent(message.content)) {
          excludedMessages.push(message)
          continue
        }
        excludedChanged = true
        excludedMessages.push(
          Object.assign({}, message, {
            content: (message.content || []).map((block) =>
              block && block.type === 'image'
                ? {
                    type: 'text',
                    text: '[图片被拦截:当前模型不支持图片,请切换支持图片的模型(该会话已按设置排除视觉桥接)]',
                  }
                : block,
            ),
          }),
        )
      }
      return excludedChanged ? { kind: 'enter', messages: excludedMessages } : decision
    }
    let changed = false
    const messages = []
    for (const message of decision.messages) {
      if (!message || !hasImageContent(message.content)) {
        messages.push(message)
        continue
      }
      changed = true
      const blocks = []
      const paths = []
      const notices = []
      for (const block of message.content) {
        if (block && block.type === 'image') {
          const materialized = await materializeImage(agent, block, signal)
          if (materialized.path) paths.push(materialized.path)
          else notices.push(materialized.notice)
        } else if (block && block.type === 'tool-result' && hasImageContent(block.content)) {
          const inner = []
          for (const nested of block.content) {
            if (nested && nested.type === 'image') {
              const materialized = await materializeImage(agent, nested, signal)
              if (materialized.path) paths.push(materialized.path)
              else notices.push(materialized.notice)
            } else {
              inner.push(nested)
            }
          }
          blocks.push(Object.assign({}, block, { content: inner }))
        } else {
          blocks.push(block)
        }
      }
      if (paths.length > 0) {
        const tool = await resolveVisionTool(agent, signal)
        if (tool) {
          blocks.push(buildBridgeInstruction(tool.name, paths))
        } else {
          const schemas = await agentToolSchemas(agent, signal)
          const hasSkillTool = schemas.some((schema) => schema.name === 'skill')
          const lines = ['[📷 图片桥接] 图片已保存但未分析:当前会话没有可用的视觉工具。']
          if (hasSkillTool) {
            lines.push('图片路径:')
            for (const path of paths) lines.push('  - ' + path)
            lines.push(
              '请先调用 skill 工具加载 vision-tools 技能(加载后 vision_glance 等视觉工具会加入你的工具集),' +
                '然后再调用 vision_glance 分析上述图片,最后回答用户。',
            )
          } else {
            lines.push(
              '当前会话运行的是极简模式(仅 bash 与文件编辑工具,不含 skill 与视觉工具)。' +
                '请在会话设置中切换到 标准模式 或 cordis 预设并加载 vision-tools 技能后重试。',
            )
          }
          blocks.push({ type: 'text', text: lines.join('\n') })
        }
      }
      for (const notice of notices) blocks.push({ type: 'text', text: notice })
      messages.push(Object.assign({}, message, { content: blocks }))
    }
    return changed ? { kind: 'enter', messages } : decision
  })

  ctx.logger.info('vision-bridge host active: bridgeModels=%s visionTool=%s', cfg.bridgeModels, cfg.visionTool)
}
