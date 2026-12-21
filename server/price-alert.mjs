/**
 * 后台价格/涨跌幅提醒：服务端评估 + Web Push 推送。
 *
 * 浏览器端只负责「配置提醒」与「订阅推送」；评估与发送都在服务端完成，
 * 因此用户关闭页面甚至关闭浏览器后，命中的条件仍会以系统通知弹出。
 *
 * 路由（/api/push/*，除公钥外均需登录）：
 *   GET  /api/push/vapid-public-key  返回可用状态与 VAPID 公钥
 *   POST /api/push/subscribe         保存当前浏览器的推送订阅
 *   POST /api/push/unsubscribe       删除指定 endpoint 的订阅
 */
import { db, now } from './db.mjs'
import { fail, ok, readJsonBody } from './http.mjs'
import { getSessionUser } from './auth.mjs'
import { normalizeTargetCode, queryStockCapitalFlow } from './capital-flow.mjs'
import { chinaDate, isTradingHours } from './trading-calendar.mjs'
import { loadVapidConfig, sendPush } from './web-push.mjs'

/** 单次向上游查询的标的数上限（与 capital-flow 的批次上限一致） */
const MAX_CODES_PER_QUERY = 50

// ---------------------------------------------------------------------------
// 订阅读写
// ---------------------------------------------------------------------------

const upsertSubscription = (userId, { endpoint, p256dh, auth, userAgent }) => {
  db.prepare(`
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET
      user_id = excluded.user_id,
      p256dh = excluded.p256dh,
      auth = excluded.auth,
      user_agent = excluded.user_agent
  `).run(userId, endpoint, p256dh, auth, userAgent ?? null, now())
}

const deleteSubscription = (userId, endpoint) => {
  db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(
    userId,
    endpoint,
  )
}

const deleteSubscriptionById = (id) => {
  db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id)
}

const getSubscriptions = (userId) =>
  db
    .prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?')
    .all(userId)

const markSubscriptionSuccess = (id) => {
  db.prepare('UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?').run(now(), id)
}

/** 记录一条「今日已推送」，返回是否为本日首次（用于去重） */
const markFiredIfNew = (userId, tradeDate, code, field) => {
  const result = db
    .prepare(`
      INSERT OR IGNORE INTO price_alert_fired (user_id, trade_date, code, field, fired_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(userId, tradeDate, code, field, now())
  return (result.changes ?? 0) > 0
}

// ---------------------------------------------------------------------------
// 条件评估
// ---------------------------------------------------------------------------

const parseAlerts = (raw) => {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

const isAlertConfig = (alert) =>
  !!alert &&
  typeof alert === 'object' &&
  ['targetPriceUp', 'targetPriceDown', 'gainPct', 'lossPct'].some(
    (key) => typeof alert[key] === 'number' && Number.isFinite(alert[key]),
  )

/** 单个标的命中的条件列表（与服务端一致的口径） */
const buildHits = (alert, quote, name) => {
  const hits = []
  const price = quote.price
  const changePct = quote.changePct
  if (price != null && alert.targetPriceUp != null && price >= alert.targetPriceUp) {
    hits.push({
      field: 'targetPriceUp',
      title: `${name} 到达目标价`,
      body: `最新价 ${price.toFixed(4)}，已涨到目标价 ${alert.targetPriceUp}。`,
    })
  }
  if (price != null && alert.targetPriceDown != null && price <= alert.targetPriceDown) {
    hits.push({
      field: 'targetPriceDown',
      title: `${name} 跌破目标价`,
      body: `最新价 ${price.toFixed(4)}，已跌到目标价 ${alert.targetPriceDown}。`,
    })
  }
  if (changePct != null && alert.gainPct != null && changePct >= alert.gainPct) {
    hits.push({
      field: 'gainPct',
      title: `${name} 当日涨幅达标`,
      body: `当日涨幅 ${changePct > 0 ? '+' : ''}${changePct.toFixed(2)}%，达到设定 +${alert.gainPct}%。`,
    })
  }
  if (changePct != null && alert.lossPct != null && changePct <= -alert.lossPct) {
    hits.push({
      field: 'lossPct',
      title: `${name} 当日跌幅达标`,
      body: `当日跌幅 ${changePct.toFixed(2)}%，达到设定 -${alert.lossPct}%。`,
    })
  }
  return hits
}

const pushToUser = async (subscriptions, payload, vapid) => {
  for (const sub of subscriptions) {
    try {
      const result = await sendPush(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        payload,
        { vapid },
      )
      if (result.gone) {
        deleteSubscriptionById(sub.id)
      } else if (result.ok) {
        markSubscriptionSuccess(sub.id)
      } else {
        console.warn(`[price-alert] 推送被拒绝 status=${result.status}`)
      }
    } catch (error) {
      console.error('[price-alert] 推送异常', error instanceof Error ? error.message : error)
    }
  }
}

/**
 * 单轮评估：汇总所有用户的提醒标的，批量取一次行情后逐用户判定并推送。
 * 同一用户/标的/条件在每个交易日只推送一次（由 price_alert_fired 去重）。
 */
export const evaluateAlerts = async (vapid, tradeDate) => {
  const rows = db
    .prepare("SELECT user_id, payload FROM user_data WHERE kind = 'watchAlerts'")
    .all()
  if (rows.length === 0) return { evaluated: false, pushed: 0 }

  const accounts = []
  const codeSet = new Set()
  for (const row of rows) {
    const alerts = parseAlerts(row.payload)
    if (!alerts) continue
    const entries = []
    for (const [rawCode, alert] of Object.entries(alerts)) {
      const code = normalizeTargetCode(rawCode)
      if (!code || !isAlertConfig(alert)) continue
      entries.push([code, alert])
      codeSet.add(code)
    }
    if (entries.length > 0) accounts.push({ userId: row.user_id, entries })
  }
  if (accounts.length === 0) return { evaluated: false, pushed: 0 }

  const codes = [...codeSet]
  const quotes = new Map()
  for (let i = 0; i < codes.length; i += MAX_CODES_PER_QUERY) {
    const batch = codes.slice(i, i + MAX_CODES_PER_QUERY)
    try {
      const payload = await queryStockCapitalFlow(batch.join(','))
      for (const stock of payload?.stocks ?? []) quotes.set(stock.code, stock)
    } catch (error) {
      console.error('[price-alert] 拉取行情失败', error instanceof Error ? error.message : error)
    }
  }
  if (quotes.size === 0) return { evaluated: true, pushed: 0 }

  let pushed = 0
  for (const { userId, entries } of accounts) {
    const subscriptions = getSubscriptions(userId)
    if (subscriptions.length === 0) continue
    for (const [code, alert] of entries) {
      const quote = quotes.get(code)
      if (!quote || quote.price == null) continue
      const name = quote.name ?? code
      for (const hit of buildHits(alert, quote, name)) {
        if (!markFiredIfNew(userId, tradeDate, code, hit.field)) continue
        await pushToUser(subscriptions, { title: hit.title, body: hit.body, url: '/' }, vapid)
        pushed += 1
      }
    }
  }
  return { evaluated: true, pushed }
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

/** 处理 /api/push/*；命中返回 true，未命中返回 false。 */
export const handlePriceAlertRoute = async (req, res, url) => {
  const { pathname } = url
  if (!pathname.startsWith('/api/push/')) return false

  const method = (req.method ?? 'GET').toUpperCase()

  if (pathname === '/api/push/vapid-public-key') {
    if (method !== 'GET') {
      fail(res, 405, 'INVALID_INPUT', '方法不支持')
      return true
    }
    const vapid = loadVapidConfig()
    ok(res, { enabled: Boolean(vapid), publicKey: vapid?.publicKey ?? '' })
    return true
  }

  const session = getSessionUser(req)
  if (!session) {
    fail(res, 401, 'UNAUTHORIZED', '未登录')
    return true
  }

  if (method !== 'POST') {
    fail(res, 405, 'INVALID_INPUT', '方法不支持')
    return true
  }
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    fail(res, 403, 'FORBIDDEN', '缺少 CSRF 校验头')
    return true
  }

  const body = await readJsonBody(req)

  if (pathname === '/api/push/subscribe') {
    const endpoint = String(body?.endpoint ?? '').trim()
    const p256dh = String(body?.keys?.p256dh ?? '').trim()
    const auth = String(body?.keys?.auth ?? '').trim()
    if (!endpoint || !p256dh || !auth) {
      fail(res, 400, 'INVALID_INPUT', '订阅信息不完整')
      return true
    }
    upsertSubscription(session.user.id, {
      endpoint,
      p256dh,
      auth,
      userAgent: req.headers['user-agent'] ?? null,
    })
    ok(res, { subscribed: true })
    return true
  }

  if (pathname === '/api/push/unsubscribe') {
    const endpoint = String(body?.endpoint ?? '').trim()
    if (endpoint) deleteSubscription(session.user.id, endpoint)
    ok(res, { subscribed: false })
    return true
  }

  fail(res, 404, 'NOT_FOUND', '接口不存在')
  return true
}

// ---------------------------------------------------------------------------
// 调度器
// ---------------------------------------------------------------------------

let schedulerStarted = false
let schedulerTimer = null
let evaluating = false

/**
 * 启动后台提醒调度：交易时段内每 intervalMs 评估一次。
 * 未配置 VAPID 密钥或显式关闭时直接返回空函数。
 */
export const startPriceAlertScheduler = ({ intervalMs = 30_000 } = {}) => {
  if (process.env.PRICE_ALERT_SCHEDULER_ENABLED === '0') {
    console.log('[price-alert] 后台推送调度已通过环境变量关闭')
    return () => {}
  }
  if (schedulerStarted) return () => {}
  const vapid = loadVapidConfig()
  if (!vapid) {
    console.log('[price-alert] 未配置 VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY，后台推送提醒未启用')
    return () => {}
  }
  schedulerStarted = true
  const tick = async () => {
    const date = new Date()
    if (!isTradingHours(date)) return
    if (evaluating) return
    evaluating = true
    try {
      await evaluateAlerts(vapid, chinaDate(date))
    } finally {
      evaluating = false
    }
  }
  const safeTick = () => {
    void tick().catch((error) => {
      console.error('[price-alert] 调度异常', error)
    })
  }
  safeTick()
  schedulerTimer = setInterval(safeTick, intervalMs)
  schedulerTimer.unref?.()
  return () => {
    if (schedulerTimer) clearInterval(schedulerTimer)
    schedulerTimer = null
    schedulerStarted = false
  }
}
