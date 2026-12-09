import { randomBytes, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"

export const DEFAULT_MAIN_SITE_URL = "https://xiaohuanxiong.com"
export const CODE_EXPIRED = 200035

export function mainOrigin(env = process.env) {
  const raw = env.XIAOHUANXIONG_MAIN_SITE_URL || env.RACCOON_MAIN_SITE_URL || DEFAULT_MAIN_SITE_URL
  return String(raw).replace(/\/+$/, "")
}

export function authBase(env = process.env) {
  const raw = env.XIAOHUANXIONG_AUTH_API_BASE || env.RACCOON_AUTH_API_BASE || `${mainOrigin(env)}/api/web/auth/v1`
  return String(raw).replace(/\/+$/, "")
}

export function llmBase(env = process.env) {
  const raw = env.XIAOHUANXIONG_LLM_BASE_URL || env.RACCOON_LLM_BASE_URL || `${mainOrigin(env)}/api/web/llm/v2`
  return String(raw).replace(/\/+$/, "")
}

export function desktopPlatform(plat = process.platform) {
  return plat === "darwin" ? "desktop-mac" : "desktop-windows"
}

export function desktopHeaders(plat = process.platform) {
  return {
    "X-Client-Platform": desktopPlatform(plat),
    "X-Client-Version": "v1.0.0",
    "X-Raccoon-Language": "zh",
  }
}

export function stripBearer(value) {
  return String(value ?? "").trim().replace(/^Bearer\s+/i, "").trim()
}

export function decodeJwtClaims(token) {
  const raw = stripBearer(token)
  const parts = raw.split(".")
  if (parts.length < 2 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8")
    const obj = JSON.parse(json)
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

export function jwtExpiryMs(token) {
  const claims = decodeJwtClaims(token)
  const exp = Number(claims?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

export function hexIdToDecimal(val) {
  const raw = String(val ?? "").trim().replace(/^0x/i, "")
  if (!raw || !/^[0-9a-fA-F]+$/.test(raw)) return ""
  try {
    return BigInt("0x" + raw).toString(10)
  } catch {
    return ""
  }
}

export function extractUserId(claims) {
  if (!claims) return ""
  for (const k of ["sid", "iss"]) {
    const dec = hexIdToDecimal(claims[k])
    if (dec) return dec
  }
  for (const k of ["sub", "id", "user_id"]) {
    const s = String(claims[k] ?? "").trim()
    if (s) return s
  }
  return ""
}

export function extractDisplayName(claims) {
  return String(claims?.name ?? "").trim()
}

export function maskPhone(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "")
  if (digits.startsWith("0086") && digits.length - 4 >= 7) digits = digits.slice(4)
  else if (digits.startsWith("86") && digits.length - 2 >= 7) digits = digits.slice(2)
  if (digits.length < 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

export function vendorErrorText(payload, fallback) {
  for (const k of ["details", "message", "msg"]) {
    if (typeof payload?.[k] === "string" && payload[k].trim()) return payload[k].trim()
  }
  if (typeof payload?.error?.message === "string" && payload.error.message.trim()) {
    return payload.error.message.trim()
  }
  return fallback
}

const phoneCache = new Map()
const PHONE_TTL_MS = 6 * 60 * 60 * 1000
const PHONE_CAP = 512

export async function accountPhoneOf(access, { fetchImpl = globalThis.fetch, origin = mainOrigin() } = {}) {
  const token = stripBearer(access)
  if (!token) return ""
  const hit = phoneCache.get(token)
  if (hit && Date.now() - hit.at < PHONE_TTL_MS) return hit.phone
  try {
    const res = await fetchImpl(`${origin}/api/web/auth/v1/user_info`, {
      headers: { Accept: "application/json", Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return ""
    const payload = await res.json().catch(() => null)
    const phone = maskPhone(payload?.data?.phone)
    if (phone) {
      if (phoneCache.size >= PHONE_CAP) {
        for (const [k, v] of phoneCache) {
          if (Date.now() - v.at >= PHONE_TTL_MS) phoneCache.delete(k)
        }
        if (phoneCache.size >= PHONE_CAP * 2) phoneCache.clear()
      }
      phoneCache.set(token, { at: Date.now(), phone })
    }
    return phone
  } catch {
    return ""
  }
}

// ---- Desktop auth.json (read-only) ------------------------------------------

function appDataDir(home, platform, env) {
  if (platform === "win32") return String(env.APPDATA ?? "").trim() || join(home, "AppData", "Roaming")
  if (platform === "darwin") return join(home, "Library", "Application Support")
  return String(env.XDG_CONFIG_HOME ?? "").trim() || join(home, ".config")
}

export function desktopAuthCandidates(home = homedir(), platform = process.platform, env = process.env) {
  for (const envKey of ["XIAOHUANXIONG_BOX_AGENT_CONFIG_DIR", "RACCOON_BOX_AGENT_CONFIG_DIR", "BOX_AGENT_CONFIG_DIR"]) {
    const v = String(env[envKey] ?? "").trim()
    if (v) return [join(v, "auth.json")]
  }
  const profiles = [join(appDataDir(home, platform, env), "office-raccoon")]
  if (platform === "win32") profiles.unshift(join(home, ".office-raccoon"))
  return [
    ...profiles.map((p) => join(p, "agent", "config", "auth.json")),
    join(home, ".box-agent", "config", "auth.json"),
  ]
}

export function desktopAuthPath(candidates = desktopAuthCandidates()) {
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return candidates[0]
}

export function readDesktopAuth(candidates = desktopAuthCandidates()) {
  const p = desktopAuthPath(candidates)
  try {
    const st = statSync(p)
    if (!st.isFile() || st.size <= 0 || st.size > 256 * 1024) return null
    const raw = JSON.parse(readFileSync(p, "utf8"))
    const access = stripBearer(raw?.access_token)
    if (!access) return null
    const claims = decodeJwtClaims(access)
    const uid = extractUserId(claims)
    const name = extractDisplayName(claims)
    const expires = jwtExpiryMs(access)
    return { access, uid, name, expires, path: p }
  } catch {
    return null
  }
}

export function sameAccount(seat, read) {
  if (!seat || !read) return false
  if (seat.uid && read.uid) return seat.uid === read.uid
  if (seat.name && read.name) return seat.name === read.name
  return false
}

// ---- Local CLI credential storage -------------------------------------------

export function defaultStateDir(env = process.env) {
  if (env.XIAOHUANXIONG_BRIDGE_STATE_DIR) return env.XIAOHUANXIONG_BRIDGE_STATE_DIR
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(xdg, "xiaohuanxiong-bridge")
}

export function credsFilePath(stateDir = defaultStateDir()) {
  return join(stateDir, "credentials.json")
}

export function loadSavedCreds(stateDir = defaultStateDir()) {
  try {
    return JSON.parse(readFileSync(credsFilePath(stateDir), "utf8"))
  } catch {
    return null
  }
}

export function saveCreds(creds, stateDir = defaultStateDir()) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const target = credsFilePath(stateDir)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(creds, null, 2), { mode: 0o600 })
  renameSync(tmp, target)
}

// ---- OAuth & Refresh --------------------------------------------------------

export function buildAuthorizeUrl(state, { origin = mainOrigin(), appName = "办公小浣熊客户端" } = {}) {
  const u = new URL("/code/authorize", origin)
  u.searchParams.set("login_source", "desktop")
  u.searchParams.set("appname", appName)
  u.searchParams.set("state", state)
  return u.toString()
}

export function parseCallbackInput(raw, expectedState = "") {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请输入回调链接或 Token")
  if (text.startsWith("{")) {
    const obj = JSON.parse(text)
    const access = stripBearer(obj?.access_token ?? obj?.accessToken ?? obj?.access)
    const refresh = stripBearer(obj?.refresh_token ?? obj?.refreshToken ?? obj?.refresh)
    if (!access) throw new Error("JSON 中缺少 access_token")
    return { direct: { access, refresh } }
  }
  if (/^bearer\s+/i.test(text)) {
    const stripped = stripBearer(text)
    if (!stripped) throw new Error("Bearer Token 不能为空")
    return { direct: { access: stripped, refresh: "" } }
  }
  if (text.split(".").length === 3 && !text.includes("://")) {
    return { direct: { access: stripBearer(text), refresh: "" } }
  }
  let u
  try {
    u = new URL(text)
  } catch {
    throw new Error("无效的回调链接或 Token 格式")
  }
  const code = (u.searchParams.get("code") || "").trim()
  const state = (u.searchParams.get("state") || "").trim()
  if (!code) throw new Error("回调链接中缺少授权码 code")
  if (expectedState && state && state !== expectedState) {
    throw new Error("回调链接 state 不匹配，请使用本次打开页面产生的回调链接")
  }
  return { code, state }
}

export async function exchangeAuthCode(code, { fetchImpl = globalThis.fetch, baseUrl = authBase() } = {}) {
  const res = await fetchImpl(`${baseUrl}/login_with_authorization_code`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ authorization_code: code }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => ({}))
  if (payload?.code === CODE_EXPIRED) {
    throw new Error("授权码已失效，请重新发起网页登录")
  }
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  const refresh = stripBearer(data?.refresh_token)
  if (!res.ok || !access || !refresh) {
    throw new Error(vendorErrorText(payload, `换取凭证失败 (HTTP ${res.status})`))
  }
  return {
    access,
    refresh,
    officeIdentity: String(data?.office_identity ?? "").trim(),
    officeOrgName: String(data?.office_org_name ?? "").trim(),
  }
}

export async function callRefreshApi(refreshToken, { fetchImpl = globalThis.fetch, baseUrl = authBase() } = {}) {
  const res = await fetchImpl(`${baseUrl}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refresh_token: stripBearer(refreshToken) }),
    signal: AbortSignal.timeout(30_000),
  })
  const payload = await res.json().catch(() => ({}))
  const data = payload?.data ?? {}
  const access = stripBearer(data?.access_token)
  const refresh = stripBearer(data?.refresh_token) || stripBearer(refreshToken)
  if (!res.ok || (payload?.code !== undefined && payload?.code !== null && payload.code !== 0) || !access) {
    const err = new Error(vendorErrorText(payload, `刷新 Token 失败 (HTTP ${res.status})`))
    err.status = res.status
    if (res.status === 401 || res.status === 403 || payload?.code === 200035) {
      err.signIn = "expired"
    }
    throw err
  }
  return {
    access,
    refresh,
    expires: jwtExpiryMs(access) || Date.now() + 3600_000,
  }
}

export async function toSuccessAuth(access, refresh, extra = {}, opts = {}) {
  const claims = decodeJwtClaims(access)
  const uid = extractUserId(claims)
  const name = extractDisplayName(claims)
  const expires = jwtExpiryMs(access)
  const phone = await accountPhoneOf(access, opts)
  return {
    type: "success",
    access,
    refresh: refresh || "",
    expires,
    accountId: name || (uid ? `Xiaohuanxiong-${uid}` : "商汤小浣熊"),
    ...(phone ? { phone, cardName: phone } : {}),
    uid: uid || "",
    ...(name ? { name } : {}),
    ...extra,
  }
}

export async function browserSignIn({
  timeoutMs = 10 * 60 * 1000,
  fetchImpl = globalThis.fetch,
  origin = mainOrigin(),
  baseUrl = authBase(),
} = {}) {
  const state = randomBytes(32).toString("hex")
  const url = new URL(buildAuthorizeUrl(state, { origin }))
  url.searchParams.set("desktop_callback", "loopback")

  let complete
  let timer
  let localOrigin
  let received = false
  let settled = false

  const done = new Promise((resolve) => {
    complete = resolve
  })

  const finish = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    complete(result)
    server.close()
    server.closeIdleConnections?.()
  }

  const server = createServer(async (req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
      })
      res.end(text)
    }
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1")
    if (req.headers.host !== localOrigin || reqUrl.pathname !== "/auth/callback") {
      return reply(404, "Not found")
    }
    if (req.method !== "GET") return reply(405, "Method not allowed")
    const q = reqUrl.searchParams
    if (q.getAll("state").length !== 1 || q.get("state") !== state) {
      return reply(400, "回调 state 不匹配，请回到原授权页重试。")
    }
    if (settled || received) return reply(409, "本次回调已处理，请返回查看结果。")
    if (q.get("error")) {
      reply(400, "登录未获授权，请重新登录。")
      finish({ type: "failed", error: "商汤小浣熊授权被拒绝，请重新登录" })
      return
    }
    const code = q.get("code") || ""
    if (q.getAll("code").length !== 1 || !code || code.length > 4096) {
      return reply(400, "回调缺少有效授权码，请回到原授权页重试。")
    }
    received = true
    try {
      const tokens = await exchangeAuthCode(code, { fetchImpl, baseUrl })
      if (settled) return reply(408, "登录已超时，请重新登录。")
      reply(200, "商汤小浣熊登录成功，可以关闭此页并返回。")
      finish(await toSuccessAuth(tokens.access, tokens.refresh, {}, { fetchImpl, origin }))
    } catch (e) {
      reply(502, "登录未完成，请返回查看错误并重新登录。")
      finish({ type: "failed", error: e?.message ?? String(e) })
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  localOrigin = `127.0.0.1:${server.address().port}`
  url.searchParams.set("redirect", `http://${localOrigin}/auth/callback`)

  timer = setTimeout(() => {
    finish({ type: "failed", error: "商汤小浣熊登录超时，请重新登录" })
  }, timeoutMs)
  timer.unref?.()

  return {
    url: url.toString(),
    instructions: "在浏览器完成商汤小浣熊登录并确认授权后，会自动返回此处；无需安装桌面客户端或手动粘贴链接。",
    method: "auto",
    async callback() {
      return await done
    },
    close() {
      finish({ type: "failed", error: "登录已取消" })
    },
  }
}

export function manualSignIn({ fetchImpl = globalThis.fetch, origin = mainOrigin(), baseUrl = authBase() } = {}) {
  const state = randomUUID()
  const url = buildAuthorizeUrl(state, { origin })
  return {
    url,
    instructions:
      "在浏览器完成商汤小浣熊登录后，复制地址栏或弹窗跳转的 office-raccoon://auth/callback?code=... 链接粘贴到下方（也支持直接粘贴 JWT access_token 或 JSON）：",
    method: "code",
    async callback(rawInput) {
      try {
        const parsed = parseCallbackInput(rawInput, state)
        const tokens = parsed.direct ? parsed.direct : await exchangeAuthCode(parsed.code, { fetchImpl, baseUrl })
        return await toSuccessAuth(tokens.access, tokens.refresh, {}, { fetchImpl, origin })
      } catch (e) {
        return { type: "failed", error: e?.message || String(e || "商汤小浣熊登录失败") }
      }
    },
  }
}

export function desktopSignIn({ fetchImpl = globalThis.fetch, origin = mainOrigin(), candidates } = {}) {
  return {
    url: "",
    instructions: "直接只读复用本机商汤小浣熊桌面客户端当前登录态（不修改客户端文件、不消耗客户端 refresh_token）。",
    method: "auto",
    async callback() {
      const read = readDesktopAuth(candidates)
      if (!read) {
        return {
          type: "failed",
          error: "未检测到本机商汤小浣熊桌面客户端登录态，请先打开并登录官方桌面端，或改用浏览器登录。",
        }
      }
      if (read.expires && read.expires <= Date.now() + 30_000) {
        return {
          type: "failed",
          error: "本机桌面客户端的 access_token 已过期，请先在客户端内刷新会话或改用浏览器登录。",
        }
      }
      return await toSuccessAuth(read.access, "", { source: "desktop" }, { fetchImpl, origin })
    },
  }
}
