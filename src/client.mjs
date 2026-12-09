import { createHash } from "node:crypto"
import { vendorErrorText } from "./auth.mjs"
import { applyThinkingLevel, thinkingOf } from "./catalog.mjs"

export const RACCOON_SESSION_HEADER = "x-magpie-xiaohuanxiong-session"
export const RESTRICTED_CODE = 200109
export const RESTRICTED_REST_S = 3 * 60 * 60

const INBOUND_SESSION_HEADERS = [
  RACCOON_SESSION_HEADER,
  "x-magpie-raccoon-session",
  "x-magpie-session",
  "x-opencode-session",
  "x-session-id",
  "session_id",
  "session-id",
  "x-session-affinity",
  "x-conversation-id",
]

function uuidish(seed) {
  const b = Buffer.from(createHash("sha256").update(seed).digest().subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
}

export function sessionFromHeaders(headers) {
  try {
    const h = new Headers(headers ?? {})
    for (const name of INBOUND_SESSION_HEADERS) {
      const value = String(h.get(name) ?? "").trim()
      if (value && !/^magpie-[0-9a-f]{24}$/.test(value)) return value.slice(0, 128)
    }
  } catch {}
  return ""
}

function firstUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return textOfContent(messages.find((m) => m?.role === "user")?.content).trim()
}

export function sessionFor(headers, body, account = "") {
  const host = sessionFromHeaders(headers)
  if (host) return host
  const first = firstUserText(body)
  if (!account || !first) return ""
  return uuidish(`xiaohuanxiong-session|${account}\0${first}`)
}

export function turnOf(session, body) {
  if (!session) return ""
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const users = messages.filter((m) => m?.role === "user")
  if (!users.length) return ""
  return `${session}-turn-${users.length}`
}

export function isRestrictedPayload(payload, text = "") {
  if ([payload?.code, payload?.error?.code].some((c) => c != null && String(c).trim() === String(RESTRICTED_CODE))) {
    return true
  }
  return String(text).includes(`[${RESTRICTED_CODE}]`)
}

export async function restrictedAnswer(res, signInState = "kept") {
  if (res.status !== 429) return null
  let text = ""
  try {
    text = await res.clone().text()
  } catch {
    return null
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  if (!isRestrictedPayload(payload, text)) return null
  res.body?.cancel().catch(() => {})
  const said = vendorErrorText(payload, "") || text.trim().slice(0, 500) || "商汤小浣熊已临时限制这个账号"
  const message = `${said}${said.includes(String(RESTRICTED_CODE)) ? "" : ` [${RESTRICTED_CODE}]`}（该账号暂停使用 3 小时）`
  const resetsAt = Math.ceil(Date.now() / 1000) + RESTRICTED_REST_S
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: "raccoon_restricted",
        code: RESTRICTED_CODE,
        resets_at: resetsAt,
      },
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(RESTRICTED_REST_S),
        "X-Magpie-Sign-In": signInState,
      },
    },
  )
}

export function rewriteSseModel(res, requestedModel, signInHeader = "kept") {
  const headers = new Headers(res.headers)
  if (signInHeader) headers.set("X-Magpie-Sign-In", signInHeader)
  if (!requestedModel || !res.body) {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  const ct = (headers.get("content-type") || "").toLowerCase()
  if (ct.includes("application/json")) {
    return (async () => {
      const text = await res.text()
      try {
        const obj = JSON.parse(text)
        if (obj && typeof obj === "object" && "model" in obj && obj.model !== requestedModel) {
          obj.model = requestedModel
          headers.delete("content-length")
          return new Response(JSON.stringify(obj), { status: res.status, statusText: res.statusText, headers })
        }
      } catch {}
      return new Response(text, { status: res.status, statusText: res.statusText, headers })
    })()
  }
  if (!ct.includes("text/event-stream")) {
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let buf = ""
  const rewriteLine = (line) => {
    if (!line.startsWith("data:")) return line
    const dataStr = line.slice(5).trim()
    if (!dataStr || dataStr === "[DONE]") return line
    try {
      const obj = JSON.parse(dataStr)
      if (obj && typeof obj === "object" && "model" in obj && obj.model !== requestedModel) {
        obj.model = requestedModel
        return "data: " + JSON.stringify(obj)
      }
    } catch {}
    return line
  }
  const stream = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ""
        if (lines.length) {
          controller.enqueue(enc.encode(lines.map(rewriteLine).join("\n") + "\n"))
        }
      },
      flush(controller) {
        buf += dec.decode()
        if (buf) controller.enqueue(enc.encode(rewriteLine(buf.replace(/\r$/, ""))))
      },
    }),
  )
  headers.delete("content-length")
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

export function createXiaohuanxiongFetch({
  fetchImpl = globalThis.fetch,
  resolveCred,
  getCatalogModels = () => [],
  warmCatalogFn = async () => {},
} = {}) {
  return async function xiaohuanxiongFetch(input, init = {}) {
    const req = input instanceof Request ? input : null
    let bodyText = init?.body
    if (bodyText === undefined && req) {
      bodyText = await req.clone().text()
    }
    let parsedBody = null
    try {
      parsedBody = typeof bodyText === "string" ? JSON.parse(bodyText) : null
    } catch {}
    const requestedModel = typeof parsedBody?.model === "string" ? parsedBody.model : ""

    let cred
    let didRenew = false
    try {
      ;({ cred, didRenew } = await resolveCred(false))
    } catch (e) {
      const expired = e?.signIn === "expired"
      return new Response(
        JSON.stringify({
          error: {
            message: e?.message ?? String(e),
            type: expired ? "authentication_error" : "api_error",
          },
        }),
        {
          status: expired ? 401 : 502,
          headers: {
            "Content-Type": "application/json",
            "X-Magpie-Sign-In": expired ? "expired" : "kept",
          },
        },
      )
    }

    await warmCatalogFn(cred.access)
    const thinking = thinkingOf(requestedModel, getCatalogModels())
    if (thinking && typeof bodyText === "string") {
      const levelled = applyThinkingLevel(bodyText, thinking)
      if (levelled) bodyText = levelled
    }

    const sendOnce = (activeCred) => {
      const headers = new Headers(init?.headers ?? req?.headers)
      const session = sessionFor(headers, parsedBody, activeCred?.uid || activeCred?.accountId || "")
      headers.delete(RACCOON_SESSION_HEADER)
      headers.delete("x-magpie-raccoon-session")
      headers.delete("x-api-key")
      headers.delete("content-length")
      headers.set("Authorization", "Bearer " + activeCred.access)
      headers.set("Content-Type", "application/json")
      headers.set("Accept", "*/*")
      headers.set("X-RACCOON-Call-Kind", "session_turn")
      if (session) {
        headers.set("X-RACCOON-Session-ID", session)
        const turn = turnOf(session, parsedBody)
        if (turn) headers.set("X-RACCOON-Turn-ID", turn)
      }
      return fetchImpl(req ? req.url : input, {
        ...init,
        method: init?.method ?? req?.method ?? "POST",
        headers,
        body: bodyText,
      })
    }

    let res = await sendOnce(cred)
    if (res.status === 401 && cred.refresh && cred.source !== "desktop") {
      try {
        const retried = await resolveCred(true)
        cred = retried.cred
        didRenew = true
        res = await sendOnce(cred)
      } catch {}
    }

    const signInState = res.status === 401 ? "expired" : didRenew && res.ok ? "renewed" : "kept"
    const restricted = await restrictedAnswer(res, signInState)
    if (restricted) return restricted
    return rewriteSseModel(res, requestedModel, signInState)
  }
}
