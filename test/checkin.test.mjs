import assert from "node:assert/strict"
import test from "node:test"
import { XiaohuanxiongBridgePlugin } from "../index.mjs"
import { isCheckinGrantBill } from "../src/usage.mjs"

const account = (id) => async () => ({ type: "oauth", access: id, uid: id, accountId: "same display name" })
const grant = () => ({ biz_type: "daily_grant", created_at: Date.now(), points: 125 })

async function fixture(cardActions = true) {
  const state = { status: "claimable", bills: [], requests: [], failBills: false }
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname
    state.requests.push(path)
    if (path.endsWith("/refresh")) {
      assert.equal(init.method, "POST")
      return Response.json({ data: { access_token: "renewed", refresh_token: "rotated" } })
    }
    assert.equal(init.method, "GET")
    if (path.endsWith("/setting_info")) {
      state.onSetting?.()
      return Response.json({ data: { daily_point_claim: { status: state.status } } })
    }
    if (path.endsWith("/bills")) {
      if (state.failOnce) {
        state.failOnce = false
        return new Response(null, { status: 401 })
      }
      if (state.failBills) return new Response(null, { status: 503 })
      return Response.json({ data: { items: state.bills } })
    }
    if (path.endsWith("/balance") && state.fallback) return new Response(null, { status: 403 })
    if (path.endsWith("/balance")) return Response.json({ data: { available_points: 200 } })
    if (path.endsWith("/entitlement_info")) return Response.json({ data: {} })
    throw new Error(`Unexpected path: ${path}`)
  }
  const { auth } = await XiaohuanxiongBridgePlugin({ magpie: { cardActions } }, { fetchImpl })
  return { auth, state }
}

test("pending claim shows a per-account action; a refresh removes it only after a daily credit", async () => {
  const { auth, state } = await fixture()
  const a = account("a")
  assert.equal((await auth.checkin(a)).outcome, "captcha")
  state.bills = [{ ...grant(), biz_type: "reward_grant" }]
  assert.equal((await auth.usage(account("b"))).actions, undefined)
  const [action] = (await auth.usage(a)).actions
  assert.equal(action.labels.zh, "领取每日积分")
  const calls = state.requests.length
  const result = await auth.action(a, {}, { id: action.id })
  assert.equal(result.url, "https://xiaohuanxiong.com/work")
  assert.match(result.messages.zh, /账号/)
  await assert.rejects(auth.action(a, {}, { id: "unknown" }))
  assert.equal(state.requests.length, calls)
  assert.equal((await auth.usage(a)).actions.length, 1)
  state.bills = [grant()]
  assert.equal((await auth.usage(a)).actions, undefined)
  assert.equal((await auth.checkin(a)).outcome, "done")
})

test("older hosts retain a manual link without card actions", async () => {
  const { auth } = await fixture(false)
  const { message } = await auth.checkin(account("a"))
  assert.match(message, /https:\/\/xiaohuanxiong\.com\/work/)
  assert.match(message, /上次签到.*已到账请忽略/)
  assert.equal((await auth.usage(account("a"))).actions, undefined)
})

test("a UID-less account keeps its pending action across renewal without sharing by name", async () => {
  const { auth, state } = await fixture()
  const a = { type: "oauth", accountId: "shared", access: "original", refresh: "first" }
  assert.equal((await auth.checkin(async () => a)).outcome, "captcha")
  const usage = await auth.usage(async () => ({ ...a, expires: 1 }))
  assert.equal(usage.signIn, "renewed")
  assert.equal(usage.actions?.[0].id, "daily-claim")
  const renewed = async () => ({ ...a, access: "renewed", refresh: "rotated" })
  assert.equal((await auth.usage(renewed)).actions?.[0].id, "daily-claim")
  const other = async () => ({ ...a, access: "other", refresh: "second" })
  assert.equal((await auth.usage(other)).actions, undefined)
  state.bills = [grant()]
  assert.equal((await auth.usage(renewed)).actions, undefined)
})

test("balance fallback restores a pending action and removes it on a confirmed claim", async () => {
  const { auth, state } = await fixture()
  state.fallback = true
  const a = account("a")
  assert.equal((await auth.usage(a)).actions.length, 1)
  state.status = "claimed"
  assert.equal((await auth.usage(a)).actions, undefined)
})

test("a rejected check-in is not cached and never reports success", async () => {
  const { auth, state } = await fixture()
  const a = account("a")
  state.failOnce = true
  const results = await Promise.all([auth.checkin(a), auth.checkin(a)])
  assert.deepEqual(results.map((result) => result.outcome), ["failed", "failed"])
  assert.equal((await auth.checkin(a)).outcome, "captcha")
})

test("overlapping check-ins share one check per account and subsequent calls recheck", async () => {
  const { auth, state } = await fixture()
  const settings = () => state.requests.filter((path) => path.endsWith("/setting_info")).length
  await Promise.all(["a", "a", "b"].map((id) => auth.checkin(account(id))))
  assert.equal(settings(), 2)
  state.status = "claimed"
  assert.equal((await auth.checkin(account("a"))).outcome, "done")
  assert.equal(settings(), 3)
  assert.equal((await auth.usage(account("a"))).actions, undefined)
  assert.equal((await auth.usage(account("b"))).actions.length, 1)
})

test("auto-grant accounts only report claimed when today's credit appears during check-in", async () => {
  const { auth, state } = await fixture()
  state.status = undefined
  state.onSetting = () => { state.bills = [grant()] }
  const check = await auth.checkin(account("a"))
  assert.equal(check.outcome, "claimed")
  assert.match(check.message, /125/)
  assert.equal((await auth.checkin(account("a"))).outcome, "done")
})

test("unreadable bills aren't an empty ledger and do not hide an explicit pending claim", async () => {
  const { auth, state } = await fixture()
  state.failBills = true
  state.status = undefined
  assert.equal((await auth.checkin(account("a"))).outcome, "failed")
  state.status = "claimable"
  assert.equal((await auth.checkin(account("a"))).outcome, "captcha")
  assert.equal((await auth.usage(account("a"))).actions.length, 1)
})

test("only a positive daily grant on the Beijing day counts", () => {
  const item = { ...grant(), created_at: "2026-12-14T16:00:00Z" }
  assert.equal(isCheckinGrantBill(item, "2026-12-14"), false)
  assert.equal(isCheckinGrantBill(item, "2026-12-15"), true)
  assert.equal(isCheckinGrantBill({ ...item, points: 0 }, "2026-12-15"), false)
  assert.equal(isCheckinGrantBill({ ...item, biz_type: "daily_spend" }, "2026-12-15"), false)
})
