import { llmBase, stripBearer } from "./auth.mjs"

export const CATALOG_TTL_MS = 10 * 60 * 1000

export const FALLBACK_MODELS = [
  { id: "raccoon-8c4485", name: "Raccoon-Work", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "raccoon-19b265", name: "Raccoon-Work-260817-A", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 1, free: false },
  { id: "raccoon-405a1c", name: "Raccoon-Work-260817-B", context: 1_000_000, output: 100_000, images: false, reasoning: false, rate: 1, free: false },
  { id: "sn-sensenova-6-8-flash", name: "SenseNova-6.8-Flash", context: 256_000, output: 63_999, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-sensenova-6-8-flash-lite", name: "SenseNova-6.8-Flash-Lite", context: 256_000, output: 63_999, images: true, reasoning: true, rate: 0, rateWas: 0.5, free: true },
  { id: "sn-glm-5-3", name: "GLM-5-3", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 0.75, free: false },
  { id: "sn-kimi-k3", name: "Kimi-K3", context: 1_000_000, output: 100_000, images: true, reasoning: true, rate: 1, free: false },
  { id: "sn-glm-5-3-flash", name: "GLM-5-3-Flash", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 0.2, free: false },
  { id: "sn-deepseek-v4-1-flash", name: "DeepSeek-V4.1-Flash", context: 1_000_000, output: 100_000, images: false, reasoning: true, rate: 0.25, free: false },
  { id: "raccoon-chat-ml-5-5", name: "Raccoon Chat (默认)", context: 180_000, output: 80_000, images: false, reasoning: true, rate: 1, free: false },
]

export const EFFORT_NAMES = ["minimal", "low", "medium", "high", "max"]
const EFFORT_LEVEL = { minimal: 1, low: 2, medium: 3, high: 4, max: 5, xhigh: 5 }

function numOf(v) {
  if (v === undefined || v === null || v === "") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

export function normalizeRaccoonThinking(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const levels = (Array.isArray(raw.display_levels) ? raw.display_levels : [])
    .map((l) => {
      const value = String(l?.value ?? l?.level ?? "").trim()
      const label = String(l?.label ?? "").trim()
      return value ? { value, label } : null
    })
    .filter(Boolean)
  const supported = raw.supported === true
  const canDisable = raw.can_disable === true
  const defaultLevel = String(raw.default_level ?? "").trim()
  if (!supported && !levels.length) return null
  return { supported, canDisable, defaultLevel, levels }
}

function levelNumber(value) {
  const m = /^level[_-]?(\d+)$/i.exec(String(value ?? "").trim())
  return m ? Number(m[1]) : NaN
}

function levelsOf(thinking) {
  return [...(thinking?.levels ?? [])].sort(
    (a, b) => (levelNumber(a.value) || 0) - (levelNumber(b.value) || 0),
  )
}

export function levelForEffort(effort, thinking) {
  if (!thinking || !levelsOf(thinking).length) return null
  const name = String(effort ?? "").trim().toLowerCase()
  if (!name) return null
  if (name === "off" || name === "none") return thinking.canDisable ? "off" : null
  const ordered = levelsOf(thinking)
  const byName = ordered.find(
    (l) =>
      l.value.toLowerCase() === name ||
      (l.label && l.label.toLowerCase() === name) ||
      levelNumber(l.value) === Number(name),
  )
  if (byName) return byName.value
  const target = EFFORT_LEVEL[name]
  if (target === undefined) return null
  const numbers = ordered.map((l) => levelNumber(l.value))
  if (numbers.every((n) => Number.isFinite(n))) {
    const above = ordered.find((l) => levelNumber(l.value) >= target)
    if (above) return above.value
    return ordered[ordered.length - 1].value
  }
  const index = Math.round(((ordered.length - 1) * (target - 1)) / 4)
  return ordered[index]?.value ?? null
}

export function applyThinkingLevel(bodyText, thinking) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return null
  if (!thinking || !levelsOf(thinking).length) return null
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  let changed = false
  const level = levelForEffort(body.reasoning_effort, thinking)
  if (level === "off") {
    if ("raccoon_thinking_level" in body) {
      delete body.raccoon_thinking_level
      changed = true
    }
  } else if (level && body.raccoon_thinking_level !== level) {
    body.raccoon_thinking_level = level
    changed = true
  }
  if ("reasoning_effort" in body) {
    delete body.reasoning_effort
    changed = true
  }
  return changed ? JSON.stringify(body) : null
}

export function variantsFor(thinking) {
  if (!thinking || !levelsOf(thinking).length) return {}
  const out = {}
  if (thinking.canDisable) out.off = {}
  for (const name of EFFORT_NAMES) {
    const level = levelForEffort(name, thinking)
    if (level && level !== "off") out[name] = { raccoon_thinking_level: level }
  }
  return out
}

export function thinkingOf(modelId, models) {
  const id = String(modelId ?? "").trim()
  if (!id) return null
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id
  const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/-p$/, "")
  const wanted = norm(bare)
  if (!wanted) return null
  const hit = (models ?? []).find((m) => norm(m.id) === wanted)
  return hit?.thinking ?? null
}

export function parseCatalog(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  const categories = Array.isArray(data?.categories) ? data.categories : []
  const seen = new Set()
  const out = []
  for (const cat of categories) {
    for (const entry of Array.isArray(cat?.models) ? cat.models : []) {
      const id = String(entry?.name || entry?.model_name || "").trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const codename = String(entry?.description ?? "").trim()
      const displayName =
        String(entry?.display_name ?? "").trim() ||
        (codename && codename.length <= 64 ? codename : id)
      const tags = (Array.isArray(entry?.tags) ? entry.tags : [])
        .map((t) => String(t ?? "").trim().toLowerCase())
        .filter(Boolean)
      const images = tags.some((t) => t === "vision" || t === "image" || t === "image-understanding")
      const context = Math.floor(
        numOf(entry?.context_window ?? entry?.contextWindow ?? entry?.params?.context_window ?? entry?.params?.contextWindow) ||
          200_000,
      )
      const output = Math.floor(
        numOf(entry?.max_tokens ?? entry?.maxTokens ?? entry?.params?.max_tokens ?? entry?.params?.maxTokens) || 64_000,
      )
      const baseRate = numOf(entry?.billing_multiplier)
      const effRate = numOf(entry?.billing_effective_multiplier)
      const rate = effRate ?? baseRate
      const free = rate === 0
      const rateWas = baseRate !== undefined && effRate !== undefined && effRate < baseRate ? baseRate : undefined
      const rawThinking = entry?.params?.raccoon_thinking
      const thinking = normalizeRaccoonThinking(rawThinking)
      const declaresThinking = !!rawThinking && typeof rawThinking === "object" && !Array.isArray(rawThinking)
      out.push({
        id,
        name: displayName,
        context,
        output,
        images,
        reasoning: declaresThinking ? thinking?.supported === true : true,
        ...(thinking ? { thinking } : {}),
        free,
        ...(rate !== undefined ? { rate } : {}),
        ...(rateWas !== undefined ? { rateWas } : {}),
      })
    }
  }
  if (!seen.has("raccoon-chat-ml-5-5")) {
    out.push({
      id: "raccoon-chat-ml-5-5",
      name: "Raccoon Chat (默认)",
      context: 180_000,
      output: 80_000,
      images: false,
      reasoning: true,
      rate: 1,
      free: false,
    })
  }
  return out
}

export function createCatalogCache({ fetchImpl = globalThis.fetch, baseUrl = llmBase } = {}) {
  let cachedModels = null
  let cachedOrigin = ""
  let cachedAt = 0
  let lastWarmFailAt = 0
  let inflight = null

  const resolveBase = () => (typeof baseUrl === "function" ? baseUrl() : baseUrl)

  async function fetchLiveModels(token = "", { force = false } = {}) {
    const base = resolveBase()
    if (!force && cachedModels && cachedOrigin === base && Date.now() - cachedAt < CATALOG_TTL_MS) {
      return cachedModels
    }
    const headers = { Accept: "application/json" }
    if (token) headers.Authorization = "Bearer " + stripBearer(token)
    const res = await fetchImpl(`${base}/model_catalog`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      throw new Error(`拉取模型目录失败 (HTTP ${res.status})`)
    }
    const payload = await res.json()
    if (payload?.code !== undefined && payload?.code !== null && payload.code !== 0) {
      throw new Error(`模型目录返回异常 code=${payload.code} ${payload.message || ""}`.trim())
    }
    const parsed = parseCatalog(payload)
    if (parsed.length) {
      cachedModels = parsed
      cachedOrigin = base
      cachedAt = Date.now()
    }
    return parsed
  }

  async function warmCatalog(token = "") {
    const base = resolveBase()
    if (cachedModels && cachedOrigin === base && Date.now() - cachedAt < CATALOG_TTL_MS) {
      return cachedModels
    }
    if (Date.now() - lastWarmFailAt < 60_000) return cachedModels || FALLBACK_MODELS
    if (!inflight) {
      inflight = fetchLiveModels(token)
        .catch(() => {
          lastWarmFailAt = Date.now()
          return cachedModels || FALLBACK_MODELS
        })
        .finally(() => {
          inflight = null
        })
    }
    const timer = new Promise((resolve) => setTimeout(() => resolve(cachedModels || FALLBACK_MODELS), 2_000))
    return await Promise.race([inflight, timer])
  }

  function currentModels() {
    return cachedModels || FALLBACK_MODELS
  }

  return { fetchLiveModels, warmCatalog, currentModels }
}

export function buildConfigModels(models = FALLBACK_MODELS) {
  const out = {}
  for (const m of models) {
    out[m.id] = {
      id: m.id,
      name: m.name,
      attachment: Boolean(m.images),
      reasoning: Boolean(m.reasoning),
      temperature: true,
      tool_call: true,
      limit: {
        context: m.context,
        output: m.output,
      },
      modalities: {
        input: m.images ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      ...(m.thinking ? { variants: variantsFor(m.thinking) } : {}),
    }
  }
  return out
}

export function buildRuntimeModel(provider, m, providerId = "xiaohuanxiong") {
  const base = {
    id: m.id,
    providerID: provider?.id || providerId,
    api: {
      id: m.id,
      url: provider?.api || llmBase(),
      npm: "@ai-sdk/openai-compatible",
    },
    name: m.name,
    capabilities: {
      temperature: true,
      reasoning: Boolean(m.reasoning),
      attachment: Boolean(m.images),
      toolcall: true,
      input: { text: true, audio: false, image: Boolean(m.images), video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context, output: m.output },
    status: "active",
    options: {},
    headers: {},
    ...(m.thinking ? { variants: variantsFor(m.thinking) } : {}),
  }
  if (m.free) {
    base.badge = "Free"
  } else if (m.rate !== undefined) {
    base.badge = `${m.rate}x`
  }
  return base
}
