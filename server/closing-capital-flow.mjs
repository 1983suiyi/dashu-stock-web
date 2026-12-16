import { db, now } from './db.mjs'
import { getSessionUser } from './auth.mjs'
import { fail, ok, readJsonBody } from './http.mjs'
import {
  isTargetCode,
  normalizeTargetCode,
  queryCapitalDirection,
  queryCapitalFlow,
  queryStockCapitalFlow,
} from './capital-flow.mjs'
import {
  chinaDate,
  isCloseCaptureWindow,
  isTradingDate,
  isTradingHours,
  snapshotExpiresAt,
} from './trading-calendar.mjs'

const MAX_CODES_PER_USER = 1_200
const MAX_CODES_PER_QUERY = 50
/** 单轮收盘抓取的标的并集上限，避免账号数增长时上游请求失控 */
const MAX_UNION_CODES = 6_000
const STALE_CLOSE_JOB_MS = 2 * 60 * 1000
const FAILED_JOB_RETRY_MS = 30 * 1000
const WATCHLIST_DEVICE_RE = /^[a-zA-Z0-9-]{20,80}$/
const MAX_WATCHLIST_AGE_MS = 180 * 24 * 60 * 60 * 1000
const EMPTY_INDICES = [
  ['000001', '上证指数'],
  ['399001', '深证成指'],
  ['399006', '创业板指'],
  ['000300', '沪深300'],
].map(([code, name]) => ({ code, name, today: null, yesterday: null, series: [], intradaySeries: [] }))

let schedulerStarted = false
let schedulerTimer = null
let captureInFlight = false
let calendarWarningDate = ''

const normalizeCodes = (codes) =>
  [...new Set((Array.isArray(codes) ? codes : [])
    .map((code) => normalizeTargetCode(code))
    .filter(Boolean))]
    .slice(0, MAX_CODES_PER_USER)

const splitIntoBatches = (items, size = MAX_CODES_PER_QUERY) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  )

const mapWithConcurrency = async (items, limit, mapper) => {
  const results = new Array(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex
        nextIndex += 1
        results[index] = await mapper(items[index], index)
      }
    }),
  )
  return results
}

const activeExpiry = (tradeDate, at = now()) => {
  const expiresAt = snapshotExpiresAt(tradeDate)
  if (expiresAt === null) {
    if (calendarWarningDate !== tradeDate) {
      calendarWarningDate = tradeDate
      console.error(
        `[capital-flow-close] 交易日历未覆盖 ${tradeDate} 之后的日期，快照暂不自动删除`,
      )
    }
    return true
  }
  return expiresAt > at
}

const tradeDateFor = (date = new Date()) => chinaDate(date)

const emptyMarketPayload = (tradeDate) => ({
  isTradingDay: true,
  date: tradeDate,
  marketTotal: {
    today: {
      mainNet: null,
      superLargeNet: null,
      smallNet: null,
      combined: null,
      amount: null,
    },
    yesterday: null,
  },
  indices: EMPTY_INDICES,
})

const saveMarketSnapshot = (tradeDate, payload, status) => {
  db.prepare(`
    INSERT INTO capital_flow_market_snapshots
      (trade_date, payload_json, status, captured_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(trade_date) DO UPDATE SET
      payload_json = excluded.payload_json,
      status = excluded.status,
      captured_at = excluded.captured_at
  `).run(tradeDate, JSON.stringify(payload), status, now())
}

const saveUserSnapshot = (userId, tradeDate, payload, status = 'complete') => {
  db.prepare(`
    INSERT INTO capital_flow_user_snapshots
      (user_id, trade_date, status, payload_json, captured_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, trade_date) DO UPDATE SET
      status = excluded.status,
      payload_json = excluded.payload_json,
      captured_at = excluded.captured_at
  `).run(userId, tradeDate, status, JSON.stringify(payload), now())
}

const mergeMarketWithPrior = (payload, previousPayload, tradeDate) => {
  const merged = payload ?? emptyMarketPayload(tradeDate)
  const fallback = previousPayload
  const fields = ['mainNet', 'superLargeNet', 'smallNet', 'combined', 'amount', 'date']
  merged.marketTotal ??= emptyMarketPayload(tradeDate).marketTotal
  for (const period of ['today', 'yesterday']) {
    const current = merged.marketTotal[period]
    const previous = fallback?.marketTotal?.[period]
    if (!current && previous) {
      merged.marketTotal[period] = previous
      continue
    }
    if (current && previous) {
      for (const field of fields) {
        if (current[field] == null) current[field] = previous[field] ?? null
      }
    }
  }

  const priorIndices = new Map(
    (fallback?.indices ?? []).map((index) => [index.code, index]),
  )
  const indices =
    merged.indices?.length > 0
      ? merged.indices
      : fallback?.indices ?? EMPTY_INDICES
  merged.indices = indices.map((index) => {
    const previous = priorIndices.get(index.code)
    if (!previous) return index
    for (const period of ['today', 'yesterday']) {
      const current = index[period]
      const old = previous[period]
      if (!current && old) {
        index[period] = old
      } else if (current && old) {
        for (const field of fields) {
          if (current[field] == null) current[field] = old[field] ?? null
        }
      }
    }
    return index
  })
  return merged
}

export const saveLastGoodMarketFlow = (payload, date = tradeDateFor()) => {
  const item = payload?.marketTotal?.today
  if (!item || item.mainNet == null && item.superLargeNet == null && item.smallNet == null) {
    return false
  }
  saveMarketSnapshot(date, payload, 'live')
  return true
}

const saveLastGoodUserItems = (userId, kind, items, isValid, date) => {
  const valid = (Array.isArray(items) ? items : []).filter(
    (item) => isTargetCode(item?.code) && isValid(item),
  )
  if (valid.length === 0) return 0

  const upsert = db.prepare(`
    INSERT INTO capital_flow_user_last_good
      (user_id, trade_date, kind, code, payload_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, trade_date, kind, code) DO UPDATE SET
      payload_json = excluded.payload_json,
      updated_at = excluded.updated_at
    WHERE payload_json <> excluded.payload_json
  `)
  db.exec('BEGIN')
  try {
    for (const item of valid) {
      upsert.run(userId, date, kind, item.code, JSON.stringify(item), now())
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return valid.length
}

export const saveLastGoodUserStockFlow = (userId, stocks, date = tradeDateFor()) =>
  saveLastGoodUserItems(
    userId,
    'stock',
    stocks,
    (stock) => stock.mainNet != null,
    date,
  )

export const saveLastGoodUserDirection = (userId, items, date = tradeDateFor()) =>
  saveLastGoodUserItems(
    userId,
    'direction',
    items,
    (item) => item.norm != null || item.recentNorm != null,
    date,
  )

export const getMarketCloseSnapshot = (at = now()) => {
  const rows = db.prepare(`
    SELECT trade_date, payload_json, status, captured_at
    FROM capital_flow_market_snapshots
    ORDER BY trade_date DESC
  `).all()
  const row = rows.find((item) => activeExpiry(item.trade_date, at))
  if (!row) return null
  try {
    return {
      ...JSON.parse(row.payload_json),
      snapshotDate: row.trade_date,
      snapshotAt: Number(row.captured_at),
      isClosingSnapshot: true,
    }
  } catch {
    return null
  }
}

const emptyMarketResponse = (at) => ({
  isTradingDay: false,
  date: chinaDate(at),
  marketTotal: { today: null, yesterday: null },
  indices: [],
})

export const getCapitalFlowForRequest = async ({
  at = new Date(),
  query = queryCapitalFlow,
} = {}) => {
  if (!isTradingHours(at)) {
    return getMarketCloseSnapshot(at.getTime()) ?? emptyMarketResponse(at)
  }
  const payload = await query()
  // 实时接口（push2.eastmoney.com）间歇性断连，若关键数据缺失则回退到最近快照
  const hasSeries = payload.indices?.some((i) => i.series?.length > 0)
  if (!hasSeries) {
    const snapshot = getMarketCloseSnapshot(at.getTime())
    if (snapshot) return snapshot
  }
  saveLastGoodMarketFlow(payload, chinaDate(at))
  return payload
}

const emptyStock = (code) => ({
  code,
  name: null,
  price: null,
  changePct: null,
  mainNet: null,
  mainPct: null,
  superLargeNet: null,
  largeNet: null,
  mediumNet: null,
  smallNet: null,
})

const emptyDirection = (code) => ({
  code,
  direction: 'unknown',
  norm: null,
  inflowStrength: null,
  outflowStrength: null,
  recentNorm: null,
  recentInflowStrength: null,
  recentOutflowStrength: null,
  amount: null,
  bars: 0,
})

export const getUserCloseSnapshot = (userId, codes, at = now()) => {
  const requested = normalizeCodes(String(codes ?? '').split(','))
  if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) {
    return {
      stocks: requested.map(emptyStock),
      direction: { items: [] },
    }
  }
  const rows = db.prepare(`
    SELECT trade_date, payload_json, captured_at
    FROM capital_flow_user_snapshots
    WHERE user_id = ? AND status = 'complete'
    ORDER BY trade_date DESC
  `).all(userId)
  const row = rows.find((item) => activeExpiry(item.trade_date, at))
  if (!row) {
    const tradeDate = chinaDate(new Date(at))
    return {
      stocks: readLastGoodItems(userId, tradeDate, 'stock', requested),
      direction: {
        items: readLastGoodItems(userId, tradeDate, 'direction', requested).map(
          (item) => ({
            code: item.code,
            direction: item.direction ?? 'unknown',
            norm: item.norm ?? null,
            inflowStrength: item.inflowStrength ?? null,
            outflowStrength: item.outflowStrength ?? null,
            recentNorm: item.recentNorm ?? null,
            recentInflowStrength: item.recentInflowStrength ?? null,
            recentOutflowStrength: item.recentOutflowStrength ?? null,
            amount: item.amount ?? null,
            bars: item.bars ?? 0,
          }),
        ),
      },
      snapshotDate: tradeDate,
      isClosingSnapshot: false,
    }
  }

  try {
    const snapshot = JSON.parse(row.payload_json)
    const stockMap = new Map((snapshot.stocks ?? []).map((stock) => [stock.code, stock]))
    const directionMap = new Map(
      (snapshot.direction?.items ?? []).map((item) => [item.code, item]),
    )
    return {
      stocks: requested.map((code) => stockMap.get(code) ?? emptyStock(code)),
      direction: {
        items: requested.map((code) =>
          directionMap.get(code) ?? emptyDirection(code),
        ),
      },
      snapshotDate: row.trade_date,
      snapshotAt: Number(row.captured_at),
      isClosingSnapshot: true,
    }
  } catch {
    return null
  }
}

export const getStockCapitalFlowForRequest = async ({
  userId,
  realtimeEnabled = false,
  codes,
  at = new Date(),
  query = queryStockCapitalFlow,
} = {}) => {
  if (!isTradingHours(at)) return getUserCloseSnapshot(userId, codes, at.getTime())
  const payload = await query(codes)
  // 集合竞价早期（09:15–09:25）上游可能尚未给出有效最新价，
  // 此时回退到收盘快照，避免开盘前整表显示为空。
  const hasQuote = payload.stocks?.some((stock) => stock.price !== null && stock.price > 0)
  if (!hasQuote) {
    const snapshot = getUserCloseSnapshot(userId, codes, at.getTime())
    if (snapshot?.stocks?.some((stock) => stock.price !== null && stock.price > 0)) {
      return snapshot
    }
  }
  if (realtimeEnabled && userId) {
    saveLastGoodUserStockFlow(userId, payload.stocks, chinaDate(at))
  }
  return payload
}

export const getCapitalDirectionForRequest = async ({
  userId,
  realtimeEnabled = false,
  codes,
  at = new Date(),
  query = queryCapitalDirection,
} = {}) => {
  if (!isTradingHours(at)) {
    const snapshot = getUserCloseSnapshot(userId, codes, at.getTime()).direction
    if (snapshot.items?.some((item) => item.norm !== null)) return snapshot
    // 收盘快照缺失（如收盘任务未运行）时，用最新分时（含上一交易日）现场估算
    return query(codes)
  }
  const payload = await query(codes)
  // 开盘前上游暂无分时数据时回退到收盘快照，避免方向面板在集合竞价期间整块为空。
  if (!payload.items?.some((item) => item.norm !== null)) {
    const snapshot = getUserCloseSnapshot(userId, codes, at.getTime()).direction
    if (snapshot.items?.some((item) => item.norm !== null)) return snapshot
  }
  if (realtimeEnabled && userId) {
    saveLastGoodUserDirection(userId, payload.items, chinaDate(at))
  }
  return payload
}

const readLastGoodItems = (userId, tradeDate, kind, codes) => {
  const rows = db.prepare(`
    SELECT code, payload_json
    FROM capital_flow_user_last_good
    WHERE user_id = ? AND trade_date = ? AND kind = ?
  `).all(userId, tradeDate, kind)
  const lastGood = new Map(
    rows.flatMap((row) => {
      try {
        return [[row.code, JSON.parse(row.payload_json)]]
      } catch {
        return []
      }
    }),
  )
  return codes.map((code) => {
    const saved = lastGood.get(code)
    return saved ? { ...emptyStock(code), ...saved } : emptyStock(code)
  })
}

const mergeItemsWithLastGood = (latest, lastGood) => {
  const prior = new Map(lastGood.map((stock) => [stock.code, stock]))
  return latest.map((stock) => {
    const saved = prior.get(stock.code)
    if (!saved) return stock
    return Object.fromEntries(
      Object.entries(stock).map(([key, value]) => {
        const needsFallback =
          value == null || (key === 'direction' && value === 'unknown')
        return [key, needsFallback ? saved[key] ?? value : value]
      }),
    )
  })
}

const readWatchlists = () => {
  const rows = db.prepare(`
    SELECT watchlists.user_id, watchlists.codes_json
    FROM realtime_watchlists AS watchlists
    JOIN users ON users.id = watchlists.user_id
    WHERE watchlists.updated_at >= ?
      AND users.status = 'active'
      AND users.realtime_enabled = 1
    ORDER BY watchlists.user_id, watchlists.device_id
  `).all(now() - MAX_WATCHLIST_AGE_MS)
  const byUser = new Map()
  for (const row of rows) {
    let codes = []
    try {
      codes = JSON.parse(row.codes_json)
    } catch {
      continue
    }
    const current = byUser.get(Number(row.user_id)) ?? new Set()
    normalizeCodes(codes).forEach((code) => current.add(code))
    byUser.set(Number(row.user_id), current)
  }
  return [...byUser].map(([userId, codes]) => ({
    userId,
    codes: [...codes].slice(0, MAX_CODES_PER_USER),
  }))
}

const claimCloseJob = (tradeDate) => {
  const currentTime = now()
  const result = db.prepare(`
    INSERT INTO capital_flow_close_jobs (trade_date, status, updated_at)
    VALUES (?, 'running', ?)
    ON CONFLICT(trade_date) DO UPDATE SET
      status = 'running',
      updated_at = excluded.updated_at,
      last_error = NULL
    WHERE (
      capital_flow_close_jobs.status = 'failed'
      AND capital_flow_close_jobs.updated_at <= ?
    ) OR (
        capital_flow_close_jobs.status = 'running'
        AND capital_flow_close_jobs.updated_at <= ?
      )
  `).run(
    tradeDate,
    currentTime,
    currentTime - FAILED_JOB_RETRY_MS,
    currentTime - STALE_CLOSE_JOB_MS,
  )
  return Number(result.changes) === 1
}

const updateCloseJob = (tradeDate, status, error = null) => {
  db.prepare(`
    UPDATE capital_flow_close_jobs
    SET status = ?, updated_at = ?, last_error = ?
    WHERE trade_date = ?
  `).run(status, now(), error, tradeDate)
}

/** 按标的并集分批抓取个股资金流，返回 code → 标的映射（同轮只抓一次，账号间共享）。 */
const fetchStocksForCodes = async (codes, queryStocks) => {
  const batches = splitIntoBatches(codes)
  const results = await mapWithConcurrency(batches, 4, async (batch) => {
    try {
      return await queryStocks(batch.join(','), {
        force: true,
        retries: 0,
        timeoutMs: 2_500,
      })
    } catch {
      return { stocks: [] }
    }
  })
  const byCode = new Map()
  for (const result of results) {
    for (const stock of result?.stocks ?? []) {
      if (isTargetCode(stock?.code)) byCode.set(stock.code, stock)
    }
  }
  return byCode
}

/** 按标的并集分批抓取资金方向估算，返回 code → 方向映射。 */
const fetchDirectionForCodes = async (codes, queryDirection) => {
  const batches = splitIntoBatches(codes)
  const results = await mapWithConcurrency(batches, 3, async (batch) => {
    try {
      return await queryDirection(batch.join(','), {
        force: true,
        retries: 0,
        timeoutMs: 2_500,
        concurrency: 2,
      })
    } catch {
      return { items: [] }
    }
  })
  const byCode = new Map()
  for (const result of results) {
    for (const item of result?.items ?? []) {
      if (isTargetCode(item?.code)) byCode.set(item.code, item)
    }
  }
  return byCode
}

export const captureClosingCapitalFlow = async ({
  tradeDate = chinaDate(),
  queryMarket = queryCapitalFlow,
  queryStocks = queryStockCapitalFlow,
  queryDirection = queryCapitalDirection,
} = {}) => {
  if (isTradingDate(tradeDate) !== true) return { captured: false, reason: 'not-trading-date' }
  if (!claimCloseJob(tradeDate)) return { captured: false, reason: 'already-claimed' }

  const heartbeat = setInterval(() => {
    try {
      db.prepare(`
        UPDATE capital_flow_close_jobs
        SET updated_at = ?
        WHERE trade_date = ? AND status = 'running'
      `).run(now(), tradeDate)
    } catch (error) {
      console.error('[capital-flow-close] 更新任务心跳失败', error)
    }
  }, 30_000)
  heartbeat.unref?.()

  try {
    let marketPayload
    try {
      marketPayload = await queryMarket({
        force: true,
        retries: 4,
        timeoutMs: 4_000,
      })
    } catch {
      marketPayload = null
    }
    const previousMarket = db.prepare(`
      SELECT payload_json
      FROM capital_flow_market_snapshots
      WHERE trade_date = ?
    `).get(tradeDate)
    let previousPayload = null
    if (previousMarket) {
      try {
        previousPayload = JSON.parse(previousMarket.payload_json)
      } catch {
        previousPayload = null
      }
    }
    marketPayload = mergeMarketWithPrior(marketPayload, previousPayload, tradeDate)
    if (marketPayload) saveMarketSnapshot(tradeDate, marketPayload, 'closed')

    const accounts = readWatchlists()
    // 取所有账号自选的标的并集：同一标的在本轮只向第三方请求一次，结果再分发到各账号快照。
    const unionCodes = [...new Set(accounts.flatMap((account) => account.codes))]
    if (unionCodes.length > MAX_UNION_CODES) {
      console.warn(
        `[capital-flow-close] ${tradeDate} 标的并集 ${unionCodes.length} 超过上限 ${MAX_UNION_CODES}，本轮仅抓取前 ${MAX_UNION_CODES} 只`,
      )
    }
    const targets = unionCodes.slice(0, MAX_UNION_CODES)
    const [stockByCode, directionByCode] = await Promise.all([
      fetchStocksForCodes(targets, queryStocks),
      fetchDirectionForCodes(targets, queryDirection),
    ])

    for (const { userId, codes } of accounts) {
      const lastGoodStocks = readLastGoodItems(userId, tradeDate, 'stock', codes)
      const lastGoodDirection = readLastGoodItems(userId, tradeDate, 'direction', codes)
      const stocks = mergeItemsWithLastGood(
        codes.map((code) => stockByCode.get(code) ?? emptyStock(code)),
        lastGoodStocks,
      )
      const direction = mergeItemsWithLastGood(
        codes.map((code) => directionByCode.get(code) ?? emptyDirection(code)),
        lastGoodDirection,
      )
      saveUserSnapshot(userId, tradeDate, {
        stocks,
        direction: { items: direction },
      })
    }

    updateCloseJob(tradeDate, 'complete')
    console.log(
      `[capital-flow-close] ${tradeDate} 完成：全市场 + ${accounts.length} 个账号快照`,
    )
    return { captured: true, accounts: accounts.length }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    updateCloseJob(tradeDate, 'failed', message)
    console.error(`[capital-flow-close] ${tradeDate} 快照失败：${message}`)
    return { captured: false, reason: 'failed', error: message }
  } finally {
    clearInterval(heartbeat)
  }
}

export const cleanupExpiredClosingSnapshots = (at = now()) => {
  const marketDates = db
    .prepare('SELECT trade_date FROM capital_flow_market_snapshots')
    .all()
  const userDates = db
    .prepare('SELECT DISTINCT trade_date FROM capital_flow_user_snapshots')
    .all()
  const expired = [...new Set([...marketDates, ...userDates].map((row) => row.trade_date))]
    .filter((tradeDate) => {
      const expiry = snapshotExpiresAt(tradeDate)
      return expiry !== null && expiry <= at
    })
  if (expired.length === 0) return 0

  const removeMarket = db.prepare(
    'DELETE FROM capital_flow_market_snapshots WHERE trade_date = ?',
  )
  const removeUser = db.prepare(
    'DELETE FROM capital_flow_user_snapshots WHERE trade_date = ?',
  )
  const removeLastGood = db.prepare(
    'DELETE FROM capital_flow_user_last_good WHERE trade_date = ?',
  )
  const removeOldJobs = db.prepare(
    'DELETE FROM capital_flow_close_jobs WHERE trade_date < ?',
  )
  const removeOldWatchlists = db.prepare(
    'DELETE FROM realtime_watchlists WHERE updated_at < ?',
  )
  db.exec('BEGIN')
  try {
    for (const tradeDate of expired) {
      removeMarket.run(tradeDate)
      removeUser.run(tradeDate)
      removeLastGood.run(tradeDate)
    }
    removeOldJobs.run(chinaDate(new Date(at - 370 * 24 * 60 * 60 * 1000)))
    removeOldWatchlists.run(at - 365 * 24 * 60 * 60 * 1000)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return expired.length
}

const syncWatchlist = async (req, res) => {
  const session = getSessionUser(req)
  if (!session) {
    fail(res, 401, 'UNAUTHORIZED', '未登录')
    return true
  }
  if (!session.user.realtimeEnabled) {
    fail(res, 403, 'FORBIDDEN', '账号未开通实时行情')
    return true
  }
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    fail(res, 403, 'FORBIDDEN', '缺少 CSRF 校验头')
    return true
  }
  if ((req.method ?? '').toUpperCase() !== 'PUT') {
    fail(res, 405, 'INVALID_INPUT', '方法不支持')
    return true
  }

  try {
    const body = await readJsonBody(req)
    const deviceId = String(body.deviceId ?? '')
    const codes = body.codes
    if (!WATCHLIST_DEVICE_RE.test(deviceId) || !Array.isArray(codes)) {
      fail(res, 400, 'INVALID_INPUT', 'deviceId 或 codes 格式不正确')
      return true
    }
    const validUniqueCodes = new Set(
      codes.map((code) => String(code ?? '').trim()).filter((code) => isTargetCode(code)),
    )
    if (validUniqueCodes.size > MAX_CODES_PER_USER) {
      fail(res, 413, 'INVALID_INPUT', '自选标的数量超过上限')
      return true
    }
    const normalized = normalizeCodes(codes)
    db.prepare(`
      INSERT INTO realtime_watchlists (user_id, device_id, codes_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, device_id) DO UPDATE SET
        codes_json = excluded.codes_json,
        updated_at = excluded.updated_at
    `).run(session.user.id, deviceId, JSON.stringify(normalized), now())
    ok(res, { synced: normalized.length })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(res, 400, 'INVALID_INPUT', message)
  }
  return true
}

export const handleClosingFlowRoute = async (req, res, url) => {
  if (url.pathname !== '/api/realtime-watchlist') return false
  return syncWatchlist(req, res)
}

export const startClosingCapitalFlowScheduler = ({
  capture = captureClosingCapitalFlow,
  intervalMs = 5_000,
} = {}) => {
  if (process.env.CLOSING_CAPITAL_FLOW_SCHEDULER_ENABLED === '0') return () => {}
  if (schedulerStarted) return () => {}
  schedulerStarted = true
  const tick = async () => {
    cleanupExpiredClosingSnapshots()
    const date = new Date()
    const tradeDate = chinaDate(date)
    if (isCloseCaptureWindow(date) && isTradingDate(tradeDate) === true && !captureInFlight) {
      captureInFlight = true
      try {
        await capture({ tradeDate })
      } finally {
        captureInFlight = false
      }
    }
  }
  const safeTick = () => {
    void tick().catch((error) => {
      console.error('[capital-flow-close] 调度异常', error)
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
