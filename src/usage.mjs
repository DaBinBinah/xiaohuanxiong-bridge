import { desktopHeaders, mainOrigin, stripBearer, vendorErrorText } from "./auth.mjs"

const DAILY_POOL_CAP = 2100
export const CLAIM_PAGE = "https://xiaohuanxiong.com/work"
export const DAILY_CLAIM_HINT =
  `上次签到时需要验证，已到账请忽略。若还没领，请在北京时间 24:00 前打开 ${CLAIM_PAGE}，在「资源用量 › 积分明细 › 每日积分领取」完成验证。`

function numOf(v) {
  if (v === undefined || v === null || v === "") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

export function beijingTodayKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 10)
}

async function apiJson(path, token, { fetchImpl = globalThis.fetch, origin = mainOrigin(), headers = {} } = {}) {
  const res = await fetchImpl(`${origin}${path}`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + stripBearer(token),
      ...headers,
    },
    signal: AbortSignal.timeout(20_000),
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error(vendorErrorText(payload, `HTTP ${res.status}`))
    err.status = res.status
    err.payload = payload
    throw err
  }
  if (payload?.code !== undefined && payload?.code !== null && payload.code !== 0) {
    const err = new Error(vendorErrorText(payload, `code=${payload.code}`))
    err.status = res.status
    err.code = payload.code
    err.payload = payload
    throw err
  }
  return payload?.data ?? payload ?? {}
}

export async function fetchIncomeBills(token, opts = {}) {
  try {
    const data = await apiJson("/api/web/points/v2/bills?type=income&paging.limit=50", token, opts)
    if (Array.isArray(data.items)) return data.items
    if (Array.isArray(data.bills)) return data.bills
  } catch (e) {
    if (e?.status === 401) throw e
  }
  const data = await apiJson("/api/web/points/v1/bills?paging.limit=50&paging.offset=0", token, opts)
  if (!Array.isArray(data.items)) throw new Error("无法读取小浣熊积分账单")
  return data.items
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === "") return 0
  if (typeof raw === "number") return raw > 1e12 ? raw : raw * 1000
  const n = Number(raw)
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000
  const parsed = Date.parse(String(raw))
  return Number.isFinite(parsed) ? parsed : 0
}

export function dailyClaimOf(settingInfo) {
  const claim = settingInfo?.daily_point_claim
  if (!claim || typeof claim !== "object") return null
  const status = String(claim.status ?? claim.state ?? "").trim().toLowerCase()
  if (status === "claimable" || claim.claimable === true || claim.can_claim === true) return "claimable"
  if (status === "claimed" || claim.claimed === true || claim.is_claimed === true) return "claimed"
  return status || null
}

export function isCheckinGrantBill(item, today) {
  if (!(numOf(item?.points) > 0)) return false
  const biz = String(item?.biz_type || item?.event_name || "").trim().toLowerCase()
  if (!["daily_grant", "checkin", "每日签到", "每日积分", "每日积分领取"].includes(biz)) return false
  const ts = parseTimestampMs(item?.created_at ?? item?.create_time)
  if (!ts) return false
  return beijingTodayKey(ts) === today
}

export async function queryUsage(token, opts = {}) {
  let balance = null
  let usedSettingFallback = false
  let claimState
  try {
    balance = await apiJson("/api/web/points/v1/balance", token, opts)
  } catch (e) {
    if (e?.status === 401) throw e
    const info = await apiJson("/api/web/office/v3/setting_info", token, {
      ...opts,
      headers: desktopHeaders(),
    })
    const avail = numOf(info?.available_points ?? info?.points ?? info?.point_balance)
    claimState = dailyClaimOf(info)
    balance = { available_points: avail ?? 0 }
    usedSettingFallback = true
  }

  const [bills, entitlement] = await Promise.all([
    fetchIncomeBills(token, opts).catch(() => []),
    apiJson("/api/web/auth/v1/entitlement_info", token, opts).catch(() => null),
  ])

  const available = numOf(balance?.available_points) ?? 0
  const dailyRemain = usedSettingFallback ? undefined : numOf(balance?.daily_points)
  const monthlyRemain = numOf(balance?.monthly_points) ?? 0
  const rewardRemain = numOf(balance?.reward_points) ?? 0
  const topupRemain = numOf(balance?.topup_points) ?? 0

  const now = Date.now()
  const today = beijingTodayKey(now)
  if (claimState === "claimed" || bills.some((bill) => isCheckinGrantBill(bill, today))) {
    opts.onClaimState?.("claimed")
  } else if (claimState === "claimable") {
    opts.onClaimState?.("claimable")
  }
  const unexpiredDaily = bills
    .filter((b) => {
      const biz = String(b?.biz_type ?? b?.event_name ?? "").toLowerCase()
      if (!biz.includes("daily") && !biz.includes("每日")) return false
      const exp = parseTimestampMs(b?.expired_at ?? b?.expire_time)
      return !exp || exp > now
    })
    .sort((a, b) => parseTimestampMs(a?.expired_at ?? a?.expire_time) - parseTimestampMs(b?.expired_at ?? b?.expire_time))

  const dailyUnexpiredTotal = unexpiredDaily.reduce((sum, b) => sum + Math.max(0, numOf(b?.points) ?? 0), 0)
  const nextExpMs = unexpiredDaily.length ? parseTimestampMs(unexpiredDaily[0]?.expired_at ?? unexpiredDaily[0]?.expire_time) : 0

  const windows = []
  if (dailyRemain !== undefined) {
    const limit = dailyUnexpiredTotal > 0 && dailyRemain <= dailyUnexpiredTotal ? dailyUnexpiredTotal : DAILY_POOL_CAP
    const used = Math.max(0, limit - dailyRemain)
    const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0
    windows.push({
      label: "Daily pool",
      name: "Daily pool",
      used: pct,
      amount: used,
      limit,
      remaining: dailyRemain,
      aside: true,
      ...(nextExpMs ? { resetsAt: nextExpMs, resets_at: Math.floor(nextExpMs / 1000) } : {}),
    })
  }

  const totalLimit = Math.max(available, dailyUnexpiredTotal + monthlyRemain + rewardRemain + topupRemain)
  const totalUsed = Math.max(0, totalLimit - available)
  const totalPct = totalLimit > 0 ? Math.min(100, (totalUsed / totalLimit) * 100) : 0
  windows.push({
    label: "Credits",
    name: "Credits",
    used: totalPct,
    amount: totalUsed,
    limit: totalLimit || available,
    remaining: available,
    ...(nextExpMs ? { resetsAt: nextExpMs, resets_at: Math.floor(nextExpMs / 1000) } : {}),
  })

  const plan =
    String(entitlement?.plan_name ?? entitlement?.plan ?? entitlement?.membership_type ?? "").trim() || undefined

  return {
    ...(plan ? { plan } : {}),
    credits: available,
    windows,
    raw: {
      available_points: available,
      ...(dailyRemain !== undefined ? { daily_points: dailyRemain } : {}),
      monthly_points: monthlyRemain,
      reward_points: rewardRemain,
      topup_points: topupRemain,
    },
  }
}

async function checkinBills(token, opts) {
  try {
    return await fetchIncomeBills(token, opts)
  } catch (e) {
    if (e?.status === 401) throw e
    return null
  }
}

export async function performCheckIn(token, opts = {}) {
  // For accounts with automatic grants, opening setting_info can cause the credit.
  const today = beijingTodayKey()
  const before = await checkinBills(token, opts)
  if (before?.some((bill) => isCheckinGrantBill(bill, today))) {
    return { outcome: "done", message: "今日积分已入账" }
  }

  const info = await apiJson("/api/web/office/v3/setting_info", token, {
    ...opts,
    headers: desktopHeaders(),
  })

  const claimState = dailyClaimOf(info)
  if (claimState === "claimable") {
    return {
      outcome: "captcha",
      message: DAILY_CLAIM_HINT,
    }
  }
  if (claimState === "claimed") {
    return {
      outcome: "done",
      message: "今日积分已领取",
    }
  }

  const bills = await checkinBills(token, opts)
  const until = Date.now() + 30 * 60_000
  if (!bills) {
    return { outcome: "failed", message: "无法核实每日积分账单，稍后再查", until }
  }
  const grant = bills.find((bill) => isCheckinGrantBill(bill, today))
  if (grant) {
    if (before) return { outcome: "claimed", message: `今日积分已到账 +${numOf(grant.points)}` }
    return { outcome: "done", message: "今日积分已入账" }
  }

  return {
    outcome: "inactive",
    message: "今日积分还未入账，稍后再查",
    until,
  }
}
