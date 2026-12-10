import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { createProxyServer } from "../bin/xiaohuanxiong-bridge-api.mjs"

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

test("standalone proxy serves /healthz, /v1/models, /v1/chat/completions, and /v1/usage with API key auth", async () => {
  const access = makeJwt({ sub: "101", exp: Math.floor(Date.now() / 1000) + 3600 })
  let capturedBody = null

  const mockFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes("/model_catalog")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            categories: [
              {
                models: [
                  {
                    name: "sn-glm-5-3-flash",
                    display_name: "GLM-5-3-Flash",
                    context_window: 1000000,
                    max_tokens: 100000,
                    params: {
                      raccoon_thinking: {
                        supported: true,
                        display_levels: [
                          { value: "level_1", label: "Minimal" },
                          { value: "level_4", label: "High" },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (u.includes("/chat/completions")) {
      capturedBody = JSON.parse(init.body)
      if (capturedBody.stream) {
        return new Response(
          'data: {"id":"c1","model":"internal-glm","choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )
      }
      return new Response(
        JSON.stringify({ id: "c2", model: "internal-glm", choices: [{ message: { role: "assistant", content: "ok" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (u.includes("/points/v1/balance")) {
      return new Response(JSON.stringify({ code: 0, data: { available_points: 900, daily_points: 300 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    if (u.includes("/points/v2/bills") || u.includes("/entitlement_info")) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    return new Response("not found", { status: 404 })
  }

  const server = createProxyServer({
    apiKey: "secret-key",
    initialCreds: { access, refresh: "ref-1", expires: Date.now() + 3600_000, uid: "101" },
    fetchImpl: mockFetch,
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`

  try {
    const health = await fetch(`${base}/healthz`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).status, "ok")

    const unauth = await fetch(`${base}/v1/models`)
    assert.equal(unauth.status, 401)

    const modelsRes = await fetch(`${base}/v1/models`, {
      headers: { Authorization: "Bearer secret-key" },
    })
    assert.equal(modelsRes.status, 200)
    const modelsJson = await modelsRes.json()
    assert.equal(modelsJson.object, "list")
    assert.ok(modelsJson.data.some((m) => m.id === "sn-glm-5-3-flash"))

    const chatRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-key" },
      body: JSON.stringify({
        model: "sn-glm-5-3-flash",
        reasoning_effort: "high",
        stream: true,
        messages: [{ role: "user", content: "测试" }],
      }),
    })
    assert.equal(chatRes.status, 200)
    const sseText = await chatRes.text()
    assert.ok(sseText.includes('"model":"sn-glm-5-3-flash"'))
    assert.equal(capturedBody.raccoon_thinking_level, "level_4")
    assert.equal("reasoning_effort" in capturedBody, false)

    const usageRes = await fetch(`${base}/v1/usage`, {
      headers: { "x-api-key": "secret-key" },
    })
    assert.equal(usageRes.status, 200)
    const usageJson = await usageRes.json()
    assert.equal(usageJson.credits, 900)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

function rawRequest({ port, method = "GET", path = "/", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }))
    })
    req.on("error", reject)
    if (body) req.write(body)
    req.end()
  })
}

test("standalone proxy rejects attacker Host, Origin (including null), and non-JSON POST, and requires apiKey on non-loopback host", async () => {
  const access = makeJwt({ sub: "102", exp: Math.floor(Date.now() / 1000) + 3600 })
  let upstreamCalls = 0
  const mockFetch = async () => {
    upstreamCalls++
    return new Response(JSON.stringify({ id: "x", choices: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }

  assert.throws(
    () =>
      createProxyServer({
        host: "0.0.0.0",
        apiKey: "",
        initialCreds: { access, refresh: "ref-1", expires: Date.now() + 3600_000, uid: "102" },
        fetchImpl: mockFetch,
      }),
    /api-key/i,
  )

  const server = createProxyServer({
    host: "127.0.0.1",
    apiKey: "",
    initialCreds: { access, refresh: "ref-1", expires: Date.now() + 3600_000, uid: "102" },
    fetchImpl: mockFetch,
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port

  try {
    const badHost = await rawRequest({
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        Host: `attacker.example:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(badHost.status, 403)

    const badOrigin = await rawRequest({
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://attacker.example:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(badOrigin.status, 403)

    const nullOrigin = await rawRequest({
      port,
      method: "GET",
      path: "/v1/usage",
      headers: {
        Host: `localhost:${port}`,
        Origin: "null",
      },
    })
    assert.equal(nullOrigin.status, 403)

    const textPlain = await rawRequest({
      port,
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ model: "sn-glm-5-3-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(textPlain.status, 415)
    assert.equal(upstreamCalls, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  const allowedOriginServer = createProxyServer({
    host: "127.0.0.1",
    apiKey: "",
    allowedOrigins: ["http://localhost:5173"],
    initialCreds: { access, refresh: "ref-1", expires: Date.now() + 3600_000, uid: "102" },
    fetchImpl: mockFetch,
  })
  await new Promise((resolve) => allowedOriginServer.listen(0, "127.0.0.1", resolve))
  const port2 = allowedOriginServer.address().port
  try {
    const okOrigin = await rawRequest({
      port: port2,
      method: "GET",
      path: "/healthz",
      headers: {
        Host: `127.0.0.1:${port2}`,
        Origin: "http://localhost:5173",
      },
    })
    assert.equal(okOrigin.status, 200)
  } finally {
    await new Promise((resolve) => allowedOriginServer.close(resolve))
  }
})
