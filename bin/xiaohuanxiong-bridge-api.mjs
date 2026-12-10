#!/usr/bin/env node
import crypto from "node:crypto"
import http from "node:http"
import readline from "node:readline/promises"
import { stdin as stdinStream, stdout as stdoutStream } from "node:process"
import { pathToFileURL } from "node:url"
import {
  authBase,
  browserSignIn,
  callRefreshApi,
  credsFilePath,
  defaultStateDir,
  exchangeAuthCode,
  jwtExpiryMs,
  llmBase,
  loadSavedCreds,
  mainOrigin,
  manualSignIn,
  parseCallbackInput,
  readDesktopAuth,
  saveCreds,
  stripBearer,
  toSuccessAuth,
} from "../src/auth.mjs"
import { FALLBACK_MODELS, createCatalogCache } from "../src/catalog.mjs"
import { createXiaohuanxiongFetch } from "../src/client.mjs"
import { queryUsage } from "../src/usage.mjs"

const DEFAULT_HOST = "127.0.0.1"
const DEFAULT_PORT = 28191
const MAX_BODY_BYTES = 64 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || "").trim().toLowerCase())
}

export function validateBindConfig({ host = DEFAULT_HOST, apiKey = "" } = {}) {
  if (!isLoopbackHost(host) && !String(apiKey || "").trim()) {
    throw new Error(
      `Refusing to bind to non-loopback host "${host}" without --api-key (or XIAOHUANXIONG_BRIDGE_API_KEY)`,
    )
  }
}

function parseAllowedOrigins(raw) {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v || "").trim()).filter(Boolean)
  }
  return String(raw || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean)
}

function isAllowedHostHeader(hostHeader, boundPort, bindHost) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false
  const raw = hostHeader.trim().toLowerCase()
  const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]"])
  const normBind = String(bindHost || "").trim().toLowerCase()
  if (normBind && normBind !== "0.0.0.0" && normBind !== "::" && normBind !== "[::]") {
    allowedHosts.add(normBind.includes(":") && !normBind.startsWith("[") ? `[${normBind}]` : normBind)
  }

  let hostname = raw
  let port = ""
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]")
    if (closeIdx === -1) return false
    hostname = raw.slice(0, closeIdx + 1)
    const rest = raw.slice(closeIdx + 1)
    if (rest) {
      if (!rest.startsWith(":")) return false
      port = rest.slice(1)
    }
  } else {
    const colonIdx = raw.lastIndexOf(":")
    if (colonIdx !== -1) {
      hostname = raw.slice(0, colonIdx)
      port = raw.slice(colonIdx + 1)
    }
  }

  if (!allowedHosts.has(hostname)) return false
  if (boundPort) return port === String(boundPort)
  return true
}

export function parseArgs(argv) {
  const opts = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    apiKey: process.env.XIAOHUANXIONG_BRIDGE_API_KEY || "",
    allowedOrigins: parseAllowedOrigins(process.env.XIAOHUANXIONG_BRIDGE_ALLOWED_ORIGINS || ""),
    login: false,
    loginManual: false,
    useDesktop: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") opts.help = true
    else if (arg === "--login") opts.login = true
    else if (arg === "--login-manual") opts.loginManual = true
    else if (arg === "--use-desktop") opts.useDesktop = true
    else if (arg === "--host" && argv[i + 1]) opts.host = argv[++i]
    else if (arg === "--port" && argv[i + 1]) opts.port = Number(argv[++i]) || DEFAULT_PORT
    else if (arg === "--api-key" && argv[i + 1]) opts.apiKey = argv[++i]
    else if (arg === "--allow-origin" && argv[i + 1]) {
      opts.allowedOrigins.push(...parseAllowedOrigins(argv[++i]))
    }
  }
  return opts
}

function timingSafeMatch(expected, actual) {
  if (!expected || !actual) return false
  const a = Buffer.from(expected, "utf8")
  const b = Buffer.from(actual, "utf8")
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function extractCallerKey(headers) {
  const xApiKey = typeof headers["x-api-key"] === "string" ? headers["x-api-key"].trim() : ""
  if (xApiKey) return xApiKey
  const auth = typeof headers.authorization === "string" ? headers.authorization.trim() : ""
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim()
  return ""
}

async function readBoundedBody(req, limitBytes = MAX_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limitBytes) {
      throw Object.assign(new Error(`Request body exceeds ${limitBytes} byte limit`), { status: 413 })
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  })
  res.end(payload)
}

export function createProxyServer({
  host = DEFAULT_HOST,
  apiKey = "",
  allowedOrigins = [],
  useDesktop = false,
  stateDir = defaultStateDir(),
  initialCreds = null,
  fetchImpl = globalThis.fetch,
  origin = mainOrigin(),
  authBaseUrl = authBase(),
  llmBaseUrl = llmBase(),
  desktopCandidates,
} = {}) {
  validateBindConfig({ host, apiKey })
  const allowedOriginSet = new Set(parseAllowedOrigins(allowedOrigins))
  let cachedCreds = initialCreds ? { ...initialCreds } : loadSavedCreds(stateDir) || {}
  let inflightRefresh = null

  const catalog = createCatalogCache({ fetchImpl, baseUrl: llmBaseUrl })

  async function resolveCred(forceRefresh = false) {
    if (useDesktop) {
      const desktop = readDesktopAuth(desktopCandidates)
      if (!desktop || !desktop.access) {
        const err = new Error("未检测到本机商汤小浣熊桌面端登录态，请先登录客户端或改用 --login")
        err.signIn = "expired"
        throw err
      }
      return { cred: { access: desktop.access, refresh: "", expires: desktop.expires, uid: desktop.uid, source: "desktop" }, didRenew: false }
    }

    const access = stripBearer(cachedCreds.access || cachedCreds.accessToken)
    const refresh = stripBearer(cachedCreds.refresh || cachedCreds.refreshToken)
    const expires = Number(cachedCreds.expires || cachedCreds.expiresAt || jwtExpiryMs(access) || 0)

    if (!forceRefresh && access && (!expires || expires > Date.now() + 60_000)) {
      return { cred: { ...cachedCreds, access, refresh, expires }, didRenew: false }
    }
    if (!refresh) {
      const err = new Error("未登录或 Token 已过期。请运行 `xiaohuanxiong-bridge-api --login` 或设置 XIAOHUANXIONG_REFRESH_TOKEN。")
      err.signIn = "expired"
      throw err
    }
    if (!inflightRefresh) {
      inflightRefresh = callRefreshApi(refresh, { fetchImpl, baseUrl: authBaseUrl })
        .then((refreshed) => {
          cachedCreds = {
            ...cachedCreds,
            access: refreshed.access,
            refresh: refreshed.refresh || refresh,
            expires: refreshed.expires,
          }
          if (!initialCreds) {
            try {
              saveCreds(cachedCreds, stateDir)
            } catch {}
          }
          return cachedCreds
        })
        .finally(() => {
          inflightRefresh = null
        })
    }
    const next = await inflightRefresh
    return { cred: next, didRenew: true }
  }

  const chatFetch = createXiaohuanxiongFetch({
    fetchImpl,
    resolveCred,
    getCatalogModels: () => catalog.currentModels(),
    warmCatalogFn: (token) => catalog.warmCatalog(token),
  })

  const server = http.createServer(async (req, res) => {
    const addr = server.address()
    const boundPort = addr && typeof addr === "object" ? addr.port : 0
    if (!isAllowedHostHeader(req.headers.host, boundPort, host)) {
      return writeJson(res, 403, { error: { message: "Forbidden Host header", type: "forbidden" } })
    }

    if (req.headers.origin !== undefined) {
      const reqOrigin = String(req.headers.origin).trim()
      if (!reqOrigin || !allowedOriginSet.has(reqOrigin)) {
        return writeJson(res, 403, { error: { message: "Forbidden Origin header", type: "forbidden" } })
      }
    }

    const reqUrl = new URL(req.url || "/", "http://127.0.0.1")

    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      return writeJson(res, 200, {
        status: "ok",
        mode: useDesktop ? "desktop" : "oauth",
        models: catalog.currentModels().length,
      })
    }

    if (apiKey && !timingSafeMatch(apiKey, extractCallerKey(req.headers))) {
      return writeJson(res, 401, { error: { message: "Invalid API key", type: "authentication_error" } })
    }

    try {
      if (req.method === "GET" && reqUrl.pathname === "/v1/models") {
        let models = FALLBACK_MODELS
        try {
          const { cred } = await resolveCred(false)
          const live = await catalog.fetchLiveModels(cred.access)
          if (live.length) models = live
        } catch {
          models = catalog.currentModels()
        }
        return writeJson(res, 200, {
          object: "list",
          data: models.map((m) => ({
            id: m.id,
            object: "model",
            created: 0,
            owned_by: "sensetime-raccoon",
            name: m.name,
            context_window: m.context,
            max_output_tokens: m.output,
          })),
        })
      }

      if (req.method === "GET" && reqUrl.pathname === "/v1/usage") {
        const { cred } = await resolveCred(false)
        const usage = await queryUsage(cred.access, { fetchImpl, origin })
        return writeJson(res, 200, usage)
      }

      if (req.method === "POST" && reqUrl.pathname === "/v1/chat/completions") {
        const contentType = String(req.headers["content-type"] || "").trim().toLowerCase()
        if (!contentType.startsWith("application/json")) {
          return writeJson(res, 415, {
            error: { message: "Content-Type must be application/json", type: "invalid_request_error" },
          })
        }
        const bodyBuf = await readBoundedBody(req, MAX_BODY_BYTES)
        const forwardHeaders = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue
          const lk = k.toLowerCase()
          if (lk === "host" || lk === "authorization" || lk === "x-api-key" || lk === "content-length") continue
          forwardHeaders.set(k, Array.isArray(v) ? v.join(", ") : v)
        }
        const upstreamRes = await chatFetch(`${llmBaseUrl}/chat/completions`, {
          method: "POST",
          headers: forwardHeaders,
          body: bodyBuf.toString("utf8"),
        })
        const outHeaders = {}
        for (const [k, v] of upstreamRes.headers.entries()) {
          if (k.toLowerCase() === "transfer-encoding") continue
          outHeaders[k] = v
        }
        res.writeHead(upstreamRes.status, outHeaders)
        if (!upstreamRes.body) {
          res.end()
          return
        }
        const reader = upstreamRes.body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(Buffer.from(value))
        }
        res.end()
        return
      }

      return writeJson(res, 404, { error: { message: `Not found: ${req.method} ${reqUrl.pathname}`, type: "not_found" } })
    } catch (err) {
      const status = Number(err?.status) || (err?.signIn === "expired" ? 401 : 500)
      if (!res.headersSent) {
        return writeJson(res, status, {
          error: {
            message: err?.message || String(err),
            type: status === 401 ? "authentication_error" : "api_error",
          },
        })
      }
      res.end()
    }
  })

  return server
}

async function runBrowserLogin() {
  const flow = await browserSignIn()
  console.log(`\n请在浏览器打开以下链接完成商汤小浣熊授权登录：\n${flow.url}\n`)
  console.log("等待浏览器自动回调中...")
  const result = await flow.callback()
  if (result.type !== "success") {
    console.error(`登录失败: ${result.error || "未知错误"}`)
    process.exitCode = 1
    return
  }
  saveCreds(result)
  console.log(`登录成功：${result.cardName || result.accountId}，凭证已保存至 ${credsFilePath()}`)
}

async function runManualLogin() {
  const rl = readline.createInterface({ input: stdinStream, output: stdoutStream })
  try {
    const flow = manualSignIn()
    console.log(`\n请在浏览器打开以下链接完成商汤小浣熊登录：\n${flow.url}\n`)
    const raw = await rl.question("粘贴回调链接 (office-raccoon://auth/callback?code=...) 或 Token: ")
    const parsed = parseCallbackInput(raw)
    const tokens = parsed.direct ? parsed.direct : await exchangeAuthCode(parsed.code)
    const result = await toSuccessAuth(tokens.access, tokens.refresh)
    saveCreds(result)
    console.log(`登录成功：${result.cardName || result.accountId}，凭证已保存至 ${credsFilePath()}`)
  } finally {
    rl.close()
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(`xiaohuanxiong-bridge-api — 商汤小浣熊独立 OpenAI 兼容本地代理

用法:
  xiaohuanxiong-bridge-api --login                                浏览器 OAuth 自动回调登录并保存凭证
  xiaohuanxiong-bridge-api --login-manual                         手动粘贴回调链接 / Token 登录
  xiaohuanxiong-bridge-api [--use-desktop] [--host 127.0.0.1] [--port 28191] [--api-key <key>]

环境变量:
  XIAOHUANXIONG_BRIDGE_API_KEY   可选，保护本地 /v1/* 接口的访问密钥
  XIAOHUANXIONG_ACCESS_TOKEN     可选，直接传入 access_token（覆盖本地凭证文件）
  XIAOHUANXIONG_REFRESH_TOKEN    可选，直接传入 refresh_token（覆盖本地凭证文件）`)
    return
  }

  if (opts.login) {
    await runBrowserLogin()
    return
  }
  if (opts.loginManual) {
    await runManualLogin()
    return
  }

  let envCreds = null
  if (process.env.XIAOHUANXIONG_ACCESS_TOKEN || process.env.XIAOHUANXIONG_REFRESH_TOKEN) {
    const access = stripBearer(process.env.XIAOHUANXIONG_ACCESS_TOKEN || "")
    const refresh = stripBearer(process.env.XIAOHUANXIONG_REFRESH_TOKEN || "")
    envCreds = { access, refresh, expires: jwtExpiryMs(access) }
  }

  const server = createProxyServer({
    host: opts.host,
    apiKey: opts.apiKey,
    allowedOrigins: opts.allowedOrigins,
    useDesktop: opts.useDesktop,
    initialCreds: envCreds,
  })

  await new Promise((resolve) => server.listen(opts.port, opts.host, resolve))
  console.log(`xiaohuanxiong-bridge-api listening on http://${opts.host}:${opts.port}`)
  console.log(`  GET  http://${opts.host}:${opts.port}/healthz`)
  console.log(`  GET  http://${opts.host}:${opts.port}/v1/models`)
  console.log(`  POST http://${opts.host}:${opts.port}/v1/chat/completions`)
  console.log(`  GET  http://${opts.host}:${opts.port}/v1/usage`)
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  main().catch((err) => {
    console.error(err?.message || err)
    process.exitCode = 1
  })
}
