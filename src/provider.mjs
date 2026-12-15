import { createHash } from "node:crypto"
import {
  accountPhoneOf,
  authBase,
  browserSignIn,
  callRefreshApi,
  desktopSignIn,
  llmBase,
  mainOrigin,
  manualSignIn,
  readDesktopAuth,
  sameAccount,
  stripBearer,
} from "./auth.mjs"
import {
  buildConfigModels,
  buildRuntimeModel,
  createCatalogCache,
} from "./catalog.mjs"
import { RACCOON_SESSION_HEADER, createXiaohuanxiongFetch } from "./client.mjs"
import { beijingTodayKey, CLAIM_PAGE, performCheckIn, queryUsage } from "./usage.mjs"

export const PROVIDER_ID = "xiaohuanxiong"
export const PROVIDER_NAME = "商汤小浣熊 (Bridge)"
const NPM = "@ai-sdk/openai-compatible"
const EARLY_MS = 60 * 1000
const REFRESH_LEAD_MS = 5 * 60 * 1000
const CLAIM_ACTION = {
  id: "daily-claim",
  label: "Claim daily credits",
  labels: { zh: "领取每日积分", "zh-TW": "領取每日積分" },
}

export function createXiaohuanxiongProviderHooks(input = {}, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const resolveOrigin = () => options.origin || mainOrigin()
  const resolveAuthBase = () => options.authBase || authBase()
  const resolveLlmBase = () => options.llmBase || llmBase()

  const catalog = createCatalogCache({ fetchImpl, baseUrl: resolveLlmBase })
  const tokenCache = new Map()
  const inflightRefresh = new Map()
  const inflightCheckins = new Map()
  const pendingClaims = new Map()

  function checkinKey(cred) {
    if (cred.uid) return `uid:${cred.uid}`
    // Keep the original hash across renewals; accountId may be a shared name.
    return tokenCache.get(cred.refresh)?.checkinKey ?? createHash("sha256").update(cred.access).digest("hex")
  }

  function readUsage(cred) {
    const key = checkinKey(cred)
    return queryUsage(cred.access, {
      fetchImpl,
      origin: resolveOrigin(),
      onClaimState(state) {
        if (state === "claimable") pendingClaims.set(key, beijingTodayKey())
        else pendingClaims.delete(key)
      },
    })
  }

  async function checkDailyCredits(cred) {
    const options = { fetchImpl, origin: resolveOrigin() }
    const today = beijingTodayKey()
    let result
    try {
      result = await performCheckIn(cred.access, options)
    } catch (e) {
      if (e?.status !== 401 || !cred.refresh || cred.source === "desktop") throw e
      ;({ cred } = await resolveCurrentAuth(cred, true))
      result = await performCheckIn(cred.access, options)
    }
    const key = checkinKey(cred)
    if (result.outcome === "captcha") pendingClaims.set(key, today)
    else if (result.outcome !== "failed") pendingClaims.delete(key)
    return result
  }

  async function persistRefreshedAuth(auth, entry) {
    const setAuth = input?.client?.auth?.set
    if (typeof setAuth !== "function" || !auth || typeof auth !== "object") return
    try {
      const body = {
        ...auth,
        type: "oauth",
        access: entry.access,
        refresh: entry.refresh,
        expires: entry.expires,
      }
      await setAuth({ path: { id: PROVIDER_ID }, body })
    } catch {
      // non-fatal
    }
  }

  async function refreshWithLock(auth, cacheKey) {
    if (inflightRefresh.has(cacheKey)) return inflightRefresh.get(cacheKey)
    const promise = (async () => {
      const currentRefresh = tokenCache.get(cacheKey)?.refresh || auth.refresh
      const refreshed = await callRefreshApi(currentRefresh, { fetchImpl, baseUrl: resolveAuthBase() })
      const entry = {
        access: refreshed.access,
        refresh: refreshed.refresh || currentRefresh,
        expires: refreshed.expires,
      }
      const cached = auth.uid || !auth.access ? entry : { ...entry, checkinKey: checkinKey(auth) }
      tokenCache.set(cacheKey, cached)
      if (entry.refresh && entry.refresh !== cacheKey) {
        tokenCache.set(entry.refresh, cached)
      }
      await persistRefreshedAuth(auth, entry)
      return entry
    })()
    inflightRefresh.set(cacheKey, promise)
    try {
      return await promise
    } finally {
      inflightRefresh.delete(cacheKey)
    }
  }

  async function resolveCurrentAuth(auth, forceRefresh = false) {
    if (!auth || typeof auth !== "object") {
      const err = new Error("未登录商汤小浣熊，请先完成登录")
      err.signIn = "expired"
      throw err
    }

    if (auth.source === "desktop") {
      const seatAccess = stripBearer(auth.access)
      const desktop = readDesktopAuth(options.desktopCandidates)
      if (desktop && sameAccount(auth, desktop) && desktop.access) {
        if (!desktop.expires || desktop.expires > Date.now() + EARLY_MS) {
          return { cred: { ...auth, access: desktop.access, expires: desktop.expires }, didRenew: false }
        }
      }
      if (seatAccess && (!auth.expires || auth.expires > Date.now() + EARLY_MS)) {
        return { cred: { ...auth, access: seatAccess }, didRenew: false }
      }
      const err = new Error("桌面端小浣熊登录态已过期，请在官方桌面端刷新后重试或改用浏览器登录")
      err.signIn = "expired"
      throw err
    }

    const cacheKey = auth.refresh || auth.accountId || auth.uid || ""
    const cached = cacheKey ? tokenCache.get(cacheKey) : null
    const access = stripBearer(cached?.access || auth.access)
    const refresh = stripBearer(cached?.refresh || auth.refresh)
    const expires = Number(cached?.expires || auth.expires || 0)

    const needsRefresh = forceRefresh || !access || (expires > 0 && expires <= Date.now() + EARLY_MS)
    if (!needsRefresh) {
      return { cred: { ...auth, access, refresh, expires }, didRenew: false }
    }
    if (!refresh) {
      const err = new Error("商汤小浣熊 access_token 已过期且无 refresh_token，请重新登录")
      err.signIn = "expired"
      throw err
    }
    const next = await refreshWithLock({ ...auth, access, refresh, expires }, cacheKey || refresh)
    return { cred: { ...auth, ...next }, didRenew: true }
  }

  return {
    "chat.headers": async (hookInput, hookOutput) => {
      const id = hookInput?.model?.providerID ?? hookInput?.provider?.info?.id
      if (id !== PROVIDER_ID || !hookInput?.sessionID || !hookOutput?.headers) return
      const session = String(hookInput.sessionID).trim()
      if (!session || /^magpie-[0-9a-f]{24}$/.test(session)) return
      hookOutput.headers[RACCOON_SESSION_HEADER] = session.slice(0, 128)
    },

    config: async (config) => {
      config.provider ??= {}
      const existing = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM,
        api: resolveLlmBase(),
        ...existing,
        models: { ...buildConfigModels(), ...(existing.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        try {
          let token = ""
          if (auth?.type === "oauth" && (auth.access || auth.source === "desktop")) {
            const { cred } = await resolveCurrentAuth(auth, false)
            token = cred.access
          }
          const live = await catalog.fetchLiveModels(token)
          if (!live.length) return provider?.models ?? {}
          return Object.fromEntries(live.map((m) => [m.id, buildRuntimeModel(provider, m, PROVIDER_ID)]))
        } catch {
          return provider?.models ?? {}
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: REFRESH_LEAD_MS,

      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.refresh || auth.source === "desktop") return undefined
        const { cred, didRenew } = await resolveCurrentAuth(auth, true)
        if (!didRenew) return undefined
        const phone = await accountPhoneOf(cred.access, { fetchImpl, origin: resolveOrigin() })
        return {
          access: cred.access,
          refresh: cred.refresh,
          expires: cred.expires,
          ...(cred.uid ? { uid: cred.uid } : {}),
          ...(cred.name ? { name: cred.name } : {}),
          ...(phone ? { phone, cardName: phone } : {}),
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth") return {}
        return {
          baseURL: resolveLlmBase(),
          apiKey: "xiaohuanxiong-bridge",
          fetch: createXiaohuanxiongFetch({
            fetchImpl,
            resolveCred: async (force) => resolveCurrentAuth(await getAuth(), force),
            getCatalogModels: () => catalog.currentModels(),
            warmCatalogFn: (token) => catalog.warmCatalog(token),
          }),
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { error: "not signed in", signIn: "kept" }
        }
        try {
          let { cred, didRenew } = await resolveCurrentAuth(auth, false)
          let result
          try {
            result = await readUsage(cred)
          } catch (e) {
            if (e?.status === 401 && cred.refresh && cred.source !== "desktop") {
              ;({ cred } = await resolveCurrentAuth(cred, true))
              didRenew = true
              result = await readUsage(cred)
            } else {
              throw e
            }
          }
          return {
            ...result,
            ...(input?.magpie?.cardActions && pendingClaims.get(checkinKey(cred)) === beijingTodayKey()
              ? { actions: [CLAIM_ACTION] } : {}),
            user: cred.cardName || cred.accountId || cred.name || cred.uid,
            signIn: didRenew ? "renewed" : "kept",
          }
        } catch (e) {
          return {
            error: e?.message ?? String(e),
            signIn: e?.signIn === "expired" ? "expired" : "kept",
          }
        }
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id !== CLAIM_ACTION.id) throw new Error("Unknown Xiaohuanxiong card action")
        return {
          url: CLAIM_PAGE,
          message: "Check the account in your browser, claim daily credits, then refresh Usage.",
          messages: { zh: "请确认浏览器登录的是同一账号，在小浣熊完成验证并领取积分，然后刷新用量卡片。" },
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !(auth.access || auth.source === "desktop")) {
          return { outcome: "failed", message: "not signed in" }
        }
        try {
          const { cred } = await resolveCurrentAuth(auth, false)
          const key = checkinKey(cred)
          if (inflightCheckins.has(key)) return await inflightCheckins.get(key)
          const check = checkDailyCredits(cred)
          inflightCheckins.set(key, check)
          try {
            return await check
          } finally {
            inflightCheckins.delete(key)
          }
        } catch (e) {
          return { outcome: "failed", message: e?.message ?? String(e) }
        }
      },

      methods: [
        {
          type: "oauth",
          label: "商汤小浣熊账号 (浏览器 OAuth 自动返回)",
          authorize: async () => browserSignIn({ fetchImpl, origin: resolveOrigin(), baseUrl: resolveAuthBase() }),
        },
        {
          type: "oauth",
          label: "商汤小浣熊桌面端登录态（只读复用本机客户端）",
          authorize: async () => desktopSignIn({ fetchImpl, origin: resolveOrigin(), candidates: options.desktopCandidates }),
        },
        {
          type: "oauth",
          label: "手动粘贴回调链接或 Token",
          authorize: async () => manualSignIn({ fetchImpl, origin: resolveOrigin(), baseUrl: resolveAuthBase() }),
        },
      ],
    },
  }
}
