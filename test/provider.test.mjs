import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as entryMod from "../index.mjs"
import {
  browserSignIn,
  decodeJwtClaims,
  desktopAuthCandidates,
  extractUserId,
  jwtExpiryMs,
  maskPhone,
  parseCallbackInput,
  readDesktopAuth,
} from "../src/auth.mjs"
import { applyThinkingLevel, levelForEffort, parseCatalog, variantsFor } from "../src/catalog.mjs"
import { restrictedAnswer, rewriteSseModel, sessionFor, turnOf } from "../src/client.mjs"
import { PROVIDER_ID, createXiaohuanxiongProviderHooks } from "../src/provider.mjs"
import { performCheckIn, queryUsage } from "../src/usage.mjs"

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

test("index.mjs strictly exports only XiaohuanxiongBridgePlugin function", () => {
  const keys = Object.keys(entryMod)
  assert.deepEqual(keys, ["XiaohuanxiongBridgePlugin"])
  assert.equal(typeof entryMod.XiaohuanxiongBridgePlugin, "function")
})

test("JWT helpers extract claims, hex sid, expiry, and masked phone", () => {
  const expSec = Math.floor(Date.now() / 1000) + 3600
  const jwt = makeJwt({ sid: "0x73d7fc", name: "RaccoonUser", exp: expSec })
  const claims = decodeJwtClaims(`Bearer ${jwt}`)
  assert.equal(extractUserId(claims), String(0x73d7fc))
  assert.equal(jwtExpiryMs(jwt), expSec * 1000)
  assert.equal(maskPhone("86 13800138000"), "138****8000")
  assert.equal(maskPhone("12345"), "")
})

test("parseCallbackInput handles deep link, state mismatch, JWT, and JSON", () => {
  const deep = parseCallbackInput("office-raccoon://auth/callback?code=abc123&state=s1", "s1")
  assert.equal(deep.code, "abc123")
  assert.throws(() => parseCallbackInput("office-raccoon://auth/callback?code=abc123&state=wrong", "s1"))

  const jwt = makeJwt({ sub: "1", exp: 9999999999 })
  const directJwt = parseCallbackInput(jwt)
  assert.equal(directJwt.direct.access, jwt)

  const directJson = parseCallbackInput(JSON.stringify({ access_token: "a.b.c", refresh_token: "r.b.c" }))
  assert.equal(directJson.direct.access, "a.b.c")
  assert.equal(directJson.direct.refresh, "r.b.c")
})

test("desktopAuthCandidates and readDesktopAuth locate and read auth.json read-only", () => {
  const macPaths = desktopAuthCandidates("/Users/test", "darwin", {})
  assert.equal(macPaths[0], "/Users/test/Library/Application Support/office-raccoon/agent/config/auth.json")
  assert.equal(macPaths[1], "/Users/test/.box-agent/config/auth.json")

  const dir = mkdtempSync(join(tmpdir(), "xhx-desktop-"))
  try {
    const file = join(dir, "auth.json")
    const jwt = makeJwt({ sub: "42", name: "DeskUser", exp: Math.floor(Date.now() / 1000) + 7200 })
    writeFileSync(file, JSON.stringify({ access_token: jwt, refresh_token: "never-spent" }))
    const read = readDesktopAuth([file])
    assert.equal(read.access, jwt)
    assert.equal(read.uid, "42")
    assert.equal(read.name, "DeskUser")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("browserSignIn completes loopback OAuth callback end-to-end", async () => {
  const access = makeJwt({ sub: "77", name: "OAuthUser", exp: Math.floor(Date.now() / 1000) + 3600 })
  const fetchImpl = async (url) => {
    if (String(url).includes("/login_with_authorization_code")) {
      return new Response(
        JSON.stringify({ code: 0, data: { access_token: access, refresh_token: "ref-1" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (String(url).includes("/user_info")) {
      return new Response(
        JSON.stringify({ code: 0, data: { phone: "13912345678" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    return new Response("not found", { status: 404 })
  }

  const flow = await browserSignIn({ fetchImpl, origin: "https://xiaohuanxiong.com", baseUrl: "https://xiaohuanxiong.com/api/web/auth/v1" })
  const authUrl = new URL(flow.url)
  const redirect = authUrl.searchParams.get("redirect")
  const state = authUrl.searchParams.get("state")
  assert.equal(authUrl.searchParams.get("desktop_callback"), "loopback")
  assert.ok(redirect.startsWith("http://127.0.0.1:"))

  const cbPromise = flow.callback()
  const cbRes = await fetch(`${redirect}?code=ok-code&state=${state}`)
  assert.equal(cbRes.status, 200)

  const result = await cbPromise
  assert.equal(result.type, "success")
  assert.equal(result.access, access)
  assert.equal(result.refresh, "ref-1")
  assert.equal(result.phone, "139****5678")
})

test("parseCatalog and thinking level mapping handle partial levels and off", () => {
  const models = parseCatalog({
    code: 0,
    data: {
      categories: [
        {
          type: "chat",
          models: [
            {
              name: "sn-qwen4-max",
              display_name: "Qwen4-Max",
              tags: ["vision"],
              context_window: 262144,
              max_tokens: 32768,
              billing_multiplier: 1,
              billing_effective_multiplier: 0,
              params: {
                raccoon_thinking: {
                  supported: true,
                  can_disable: true,
                  default_level: "off",
                  display_levels: [
                    { value: "level_1", label: "Minimal" },
                    { value: "level_3", label: "Medium" },
                    { value: "level_5", label: "Max" },
                  ],
                },
              },
            },
          ],
        },
      ],
    },
  })

  const qwen = models.find((m) => m.id === "sn-qwen4-max")
  assert.ok(qwen)
  assert.equal(qwen.images, true)
  assert.equal(qwen.free, true)
  assert.equal(levelForEffort("low", qwen.thinking), "level_3")
  assert.equal(levelForEffort("high", qwen.thinking), "level_5")
  assert.equal(levelForEffort("off", qwen.thinking), "off")

  const variants = variantsFor(qwen.thinking)
  assert.deepEqual(variants.low, { raccoon_thinking_level: "level_3" })
  assert.deepEqual(variants.off, {})

  const rewritten = JSON.parse(
    applyThinkingLevel(JSON.stringify({ model: "sn-qwen4-max", reasoning_effort: "low", messages: [] }), qwen.thinking),
  )
  assert.equal(rewritten.raccoon_thinking_level, "level_3")
  assert.equal("reasoning_effort" in rewritten, false)
})

test("restrictedAnswer maps 200109 on 429 to 3-hour Retry-After cooldown", async () => {
  const upstream = new Response(
    JSON.stringify({ code: 200109, message: "检测到异常调用，账号已临时限制使用" }),
    { status: 429, headers: { "Content-Type": "application/json" } },
  )
  const out = await restrictedAnswer(upstream, "kept")
  assert.ok(out)
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("Retry-After"), "10800")
  const body = await out.json()
  assert.equal(body.error.code, 200109)
  assert.ok(body.error.resets_at > Math.floor(Date.now() / 1000))
})

test("rewriteSseModel rewrites streaming SSE and JSON model names", async () => {
  const sseBody = 'data: {"id":"1","model":"internal-xyz","choices":[]}\n\ndata: [DONE]\n\n'
  const res = new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  const rewritten = await rewriteSseModel(res, "sn-glm-5-3-flash", "kept")
  const text = await rewritten.text()
  assert.ok(text.includes('"model":"sn-glm-5-3-flash"'))
  assert.equal(rewritten.headers.get("X-Magpie-Sign-In"), "kept")

  const jsonRes = new Response(JSON.stringify({ id: "2", model: "internal-xyz" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
  const rewrittenJson = await rewriteSseModel(jsonRes, "sn-glm-5-3-flash", "renewed")
  const parsed = await rewrittenJson.json()
  assert.equal(parsed.model, "sn-glm-5-3-flash")
})

test("sessionFor and turnOf derive stable session/turn headers", () => {
  const body = { messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "next" }] }
  const s1 = sessionFor({}, body, "user-1")
  const s2 = sessionFor({ "x-magpie-session": "magpie-0123456789abcdef01234567" }, body, "user-1")
  assert.equal(s1, s2)
  assert.equal(turnOf(s1, body), `${s1}-turn-2`)
  assert.equal(sessionFor({ "x-session-id": "custom-sess" }, body, "user-1"), "custom-sess")
})

test("queryUsage falls back to setting_info on 403 and performCheckIn detects captcha", async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/points/v1/balance")) return new Response(JSON.stringify({ message: "forbidden" }), { status: 403 })
    if (u.includes("/office/v3/setting_info")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { available_points: 1500, daily_point_claim: { status: "claimable" } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (u.includes("/points/v2/bills")) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), { status: 200 })
    }
    if (u.includes("/entitlement_info")) {
      return new Response(JSON.stringify({ code: 0, data: { plan_name: "Pro" } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }

  const usage = await queryUsage("tok", { fetchImpl, origin: "https://xiaohuanxiong.com" })
  assert.equal(usage.credits, 1500)
  assert.equal(usage.plan, "Pro")

  const checkin = await performCheckIn("tok", { fetchImpl, origin: "https://xiaohuanxiong.com" })
  assert.equal(checkin.outcome, "captcha")
})

test("performCheckIn returns Magpie-valid outcome inactive with until when daily points are not yet credited", async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes("/office/v3/setting_info")) {
      return new Response(JSON.stringify({ code: 0, data: { available_points: 500 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    if (u.includes("/points/v2/bills") || u.includes("/points/v1/bills")) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    return new Response("{}", { status: 404 })
  }

  const now = Date.now()
  const checkin = await performCheckIn("tok", { fetchImpl, origin: "https://xiaohuanxiong.com" })
  assert.equal(checkin.outcome, "inactive")
  assert.equal("retryAfterMs" in checkin, false)
  assert.equal(typeof checkin.until, "number")
  assert.ok(checkin.until >= now + 29 * 60_000)
})

test("provider hooks refresh on 401 and persist rotated refresh token via client.auth.set", async () => {
  const oldAccess = makeJwt({ sub: "9", exp: Math.floor(Date.now() / 1000) + 3600 })
  const newAccess = makeJwt({ sub: "9", exp: Math.floor(Date.now() / 1000) + 7200 })
  const savedBodies = []
  let chatCalls = 0
  let lastAuthHeader = ""

  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u.includes("/model_catalog")) {
      return new Response(JSON.stringify({ code: 0, data: { categories: [] } }), { status: 200 })
    }
    if (u.includes("/auth/v1/refresh")) {
      return new Response(
        JSON.stringify({ code: 0, data: { access_token: newAccess, refresh_token: "ref-rotated" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (u.includes("/chat/completions")) {
      chatCalls++
      lastAuthHeader = new Headers(init.headers).get("Authorization")
      if (chatCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 })
      }
      return new Response(JSON.stringify({ id: "ok", model: "upstream-model", choices: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    return new Response("{}", { status: 404 })
  }

  const hooks = createXiaohuanxiongProviderHooks(
    {
      client: {
        auth: {
          set: async ({ path, body }) => {
            assert.equal(path.id, PROVIDER_ID)
            savedBodies.push(body)
          },
        },
      },
    },
    { fetchImpl },
  )

  const authRecord = { type: "oauth", access: oldAccess, refresh: "ref-old", expires: Date.now() + 3600_000, uid: "9" }
  const loaded = await hooks.auth.loader(async () => authRecord)
  const res = await loaded.fetch(`${loaded.baseURL}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hi" }] }),
  })

  assert.equal(res.status, 200)
  assert.equal(chatCalls, 2)
  assert.equal(lastAuthHeader, `Bearer ${newAccess}`)
  assert.equal(savedBodies.length, 1)
  assert.equal(savedBodies[0].refresh, "ref-rotated")
  const json = await res.json()
  assert.equal(json.model, "sn-glm-5-3-flash")
})
