/**
 * 资金流向代理。
 *
 * 数据源：东方财富 push2 公开接口（无鉴权）。
 * - 大盘实时：push2.eastmoney.com/api/qt/ulist.np/get  一次拉 4 个指数
 * - 大盘历史：push2his.eastmoney.com/api/qt/stock/fflow/daykline/get
 * - 个股实时：push2.eastmoney.com/api/qt/ulist.np/get  一次批量拉多只股票
 *
 * 大盘返回结构（供"实时行情"面板消费）：
 * {
 *   isTradingDay: boolean,
 *   date: 'YYYY-MM-DD',
 *   indices: [{ code, name, today:{mainNet,superLargeNet,smallNet}, yesterday:{...} }]
 * }
 * 个股返回结构：{ stocks: [{ code, name, price, changePct, mainNet, mainPct, superLargeNet, largeNet, mediumNet, smallNet }] }
 */

const INDICES = [
  { secid: '1.000001', code: '000001', name: '上证指数' },
  { secid: '0.399001', code: '399001', name: '深证成指' },
  { secid: '0.399006', code: '399006', name: '创业板指' },
  { secid: '1.000300', code: '000300', name: '沪深300' },
]

/** 上游单次请求超时（毫秒） */
const UPSTREAM_TIMEOUT_MS = 3_000
/** 单个上游逻辑请求的总预算（含重试与退避），避免上游故障时退避累积到数十秒 */
const UPSTREAM_BUDGET_MS = 3_500
/** 重试退避：基数 × 尝试次数，封顶 1.5s */
const RETRY_BACKOFF_BASE_MS = 300
const RETRY_BACKOFF_MAX_MS = 1_000

const CACHE_TTL_MS = 30_000
let cache = null
let capitalFlowInFlight = null

/** 历史资金流缓存：push2his 接口不稳定，失败时回退到最近一次成功结果，避免"与昨日对比"消失 */
const historyCache = new Map() // secid -> { latestDate, today, yesterday, series }

/** 分时资金流缓存：仅缓存当日数据，下一个交易日自动失效 */
const intradayCache = new Map() // secid -> { date, series }
/** 分时资金流聚合粒度（分钟） */
const INTRADAY_AGGREGATE_MINUTES = 5

/** 个股资金流缓存：按查询的股票组合缓存，TTL 与大盘一致 */
const stockCache = new Map()
const stockInFlight = new Map()
/** 单次最多查询的股票数，避免上游限流 */
const MAX_STOCK_QUERY = 50
/** 股票名称搜索缓存，减少重复访问上游 */
const stockSearchCache = new Map()
const directionInFlight = new Map()

const fetchJson = async (
  url,
  retries = 2,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  budgetMs = UPSTREAM_BUDGET_MS,
) => {
  // 总预算：无论重试多少次，整个逻辑请求的耗时都不超过 budgetMs，避免上游故障时长时间挂起
  const deadline = Date.now() + budgetMs
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`上游请求超出总预算 ${budgetMs}ms`)
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, remaining))
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://data.eastmoney.com/',
        },
        signal: controller.signal,
      })
      clearTimeout(timer)
      return await res.json()
    } catch (err) {
      if (attempt === retries) throw err
      const backoff = Math.min(RETRY_BACKOFF_BASE_MS * (attempt + 1), RETRY_BACKOFF_MAX_MS)
      const wait = Math.min(backoff, deadline - Date.now())
      if (wait <= 0) throw err
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

/** 实时资金流：一次请求拉 4 个指数（东方财富） */
const fetchRealtime = async ({ retries = 6, timeoutMs = 4_000 } = {}) => {
  const secids = INDICES.map((i) => i.secid).join(',')
  const url =
    'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2' +
    `&secids=${secids}` +
    '&fields=f12,f14,f62,f66,f84'
  // push2 实时接口间歇性断连，给更宽松的预算支持多次重试
  const json = await fetchJson(url, retries, timeoutMs, 15_000)
  const diff = json?.data?.diff ?? []
  const map = new Map(diff.map((d) => [d.f12, d]))
  return INDICES.map((idx) => {
    const d = map.get(idx.code)
    // 东财收盘后或接口异常时可能返回空数据，此时返回 null 而非 0，避免误导
    if (!d || d.f62 === undefined || d.f62 === null) return null
    return {
      code: idx.code,
      name: idx.name,
      mainNet: Number(d.f62), // 主力净流入（元）
      superLargeNet: Number(d.f66 ?? 0), // 超大单净流入（元）
      smallNet: Number(d.f84 ?? 0), // 小单净流入（元，≈ 散户）
    }
  })
}

/** 实时指数行情：腾讯接口，一次拉上证+深证+创业板+沪深300（稳定，不依赖东财）。
 *  返回：{ code -> { price, change, changePct, amount } }，amount 单位为元。
 */
const fetchAmountRealtime = async ({ timeoutMs = 8_000 } = {}) => {
  const url = 'https://qt.gtimg.cn/q=sh000001,sz399001,sz399006,sh000300'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: controller.signal,
  })
  clearTimeout(timer)
  const text = await res.text()
  // 腾讯字段：parts[3]=现价, parts[31]=涨跌额, parts[32]=涨跌幅(%), parts[37]=成交额(万元)
  // 同时提取 code 与名称
  const result = {}
  const lines = text.split(';').filter((l) => l.trim())
  for (const line of lines) {
    const m = line.match(/v_(?:sh|sz)(\d+)="(.*)"/)
    if (!m) continue
    const code = m[1]
    const parts = m[2].split('~')
    const price = Number(parts[3] ?? 0) || null
    const change = Number(parts[31] ?? 0) || null
    const changePct = Number(parts[32] ?? 0) || null
    const amountWan = Number(parts[37] ?? 0)
    result[code] = {
      price: price && price > 0 ? price : null,
      change: change !== null ? change : null,
      changePct: changePct !== null ? changePct : null,
      amount: amountWan * 1e4, // 万元 → 元
    }
  }
  // 兼容旧用法：保留 sh/sz 合计成交额
  result.sh = (result['000001']?.amount ?? 0)
  result.sz = (result['399001']?.amount ?? 0)
  return result
}

/** 计算最近 N 个自然日的日期字符串（YYYY-MM-DD），从今天往前数 */
const recentDates = (n) => {
  const out = []
  const d = new Date()
  for (let i = 0; i < n; i += 1) {
    const day = new Date(d)
    day.setDate(d.getDate() - i)
    out.push(
      `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`,
    )
  }
  return out
}

/**
 * 分时成交额：取最近 2 个交易日的分时数据，返回「今日累计」和「昨日截至当前时间累计」。
 * 用于与同花顺「较昨」口径一致（同时段对比）。
 * 失败时返回 null，降级到日K线全天对比。
 */
const fetchAmountTrend = async (secid, { retries = 6, timeoutMs } = {}) => {
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/trends2/get' +
    `?secid=${secid}` +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    '&iscr=0&ndays=2'
  let json
  try {
    json = await fetchJson(url, retries, timeoutMs)
  } catch {
    return null
  }
  const trends = json?.data?.trends ?? []
  if (trends.length === 0) return null
  const [todayStr] = recentDates(1)
  const now = new Date()
  const curHM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  let todayAmount = 0
  let yesterdayAmount = 0
  for (const line of trends) {
    const parts = line.split(',')
    const dt = parts[0] // "2026-11-27 14:51"
    const hm = dt.split(' ')[1] ?? ''
    const amount = Number(parts[6] ?? 0)
    if (dt.startsWith(todayStr)) {
      todayAmount += amount
    } else if (hm <= curHM) {
      yesterdayAmount += amount
    }
  }
  return { todayAmount, yesterdayAmount }
}

/** 历史成交额：取最近 8 个交易日，按日期匹配上一交易日。
 *  作为分时接口的降级方案，返回全天成交额。 */
const fetchAmountHistory = async (secid, { retries = 8, timeoutMs } = {}) => {
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
    '?klt=101&fqt=1&lmt=8&end=20500101' +
    '&fields1=f1,f2,f3,f4,f5,f6' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57' +
    `&secid=${secid}`
  let json
  try {
    json = await fetchJson(url, retries, timeoutMs)
  } catch {
    return { yesterday: null }
  }
  const klines = json?.data?.klines ?? []
  const map = new Map()
  for (const line of klines) {
    if (!line) continue
    const parts = line.split(',')
    // 字段顺序：日期,开盘,收盘,最高,最低,成交量,成交额
    map.set(parts[0], { date: parts[0], amount: Number(parts[6] ?? 0) })
  }
  // 按日期找上一交易日，跳过周末和休市日
  const [, yesterday] = recentDates(2)
  const sorted = [...map.keys()].sort().reverse()
  const findPrev = (dateStr) => {
    // 优先精确匹配；若当日无数据（非交易日），取该日期之前最近的一条
    if (map.has(dateStr)) return map.get(dateStr)
    const prev = sorted.find((k) => k < dateStr)
    return prev ? map.get(prev) : null
  }
  return {
    yesterday: findPrev(yesterday),
  }
}

/**
 * 历史资金流：取最近 8 个交易日，按日期匹配上一交易日。
 * 最新日期用于判断今日是否交易日，避免额外请求。
 */
/** 资金流历史天数：用于曲线图展示近 N 个交易日 */
const FLOW_HISTORY_LIMIT = 30

const fetchHistory = async (secid, { retries = 6, timeoutMs = 4_000 } = {}) => {
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get' +
    `?lmt=${FLOW_HISTORY_LIMIT}&klt=101&fields1=f1,f2,f3,f7` +
    '&fields2=f51,f52,f53,f54,f55,f56' +
    `&secid=${secid}`
  try {
    // 历史接口不稳定且并发时易超时，给更宽松的预算
    const json = await fetchJson(url, retries, timeoutMs, 12_000)
    const klines = json?.data?.klines ?? []
    if (!klines.length) throw new Error('empty history')
    const map = new Map()
    for (const line of klines) {
      if (!line) continue
      const parts = line.split(',')
      // 字段顺序（东方财富 fflow daykline）：日期,主力(f52),小单(f53),中单(f54),大单(f55),超大单(f56),主力净比,...
      map.set(parts[0], {
        date: parts[0],
        mainNet: Number(parts[1] ?? 0),
        smallNet: Number(parts[2] ?? 0),
        superLargeNet: Number(parts[5] ?? 0),
      })
    }
    const sorted = [...map.keys()].sort()
    const latestDate = sorted.length ? sorted[sorted.length - 1] : ''
    // 按日期找上一交易日，跳过周末和休市日
    const [today, yesterday] = recentDates(2)
    const findPrev = (dateStr) => {
      if (map.has(dateStr)) return map.get(dateStr)
      const prev = sorted.slice().reverse().find((k) => k < dateStr)
      return prev ? map.get(prev) : null
    }
    // 完整历史序列（按日期升序），供前端绘制资金流曲线图
    const series = sorted.map((date) => map.get(date))
    const result = {
      latestDate,
      today: map.has(today) ? map.get(today) : null,
      yesterday: findPrev(yesterday),
      series,
    }
    // 成功则更新缓存，供后续失败时回退
    historyCache.set(secid, result)
    return result
  } catch {
    // push2his 接口不稳定时，回退到最近一次成功的历史数据；
    // 旧缓存可能不含 series 字段，补齐为空数组以保证前端兼容。
    const cached = historyCache.get(secid)
    if (cached) {
      if (!Array.isArray(cached.series)) cached.series = []
      return cached
    }
    return { latestDate: '', today: null, yesterday: null, series: [] }
  }
}

/**
 * 分时资金流：取当日 1 分钟级累计净流入，聚合为 5 分钟粒度。
 * 资金流为累计值（从开盘到当前时刻），5 分钟聚合取每 5 分钟末的累计值。
 */
const fetchIntradayFlow = async (secid, { retries = 6, timeoutMs = 4_000 } = {}) => {
  const todayStr = new Date().toISOString().slice(0, 10)
  // 缓存命中且为当日数据则直接返回
  const cached = intradayCache.get(secid)
  if (cached && cached.date === todayStr) return cached.series

  const url =
    'https://push2.eastmoney.com/api/qt/stock/fflow/kline/get' +
    '?klt=1&lmt=240&fields1=f1,f2,f3,f7' +
    '&fields2=f51,f52,f53,f54,f55,f56' +
    `&secid=${secid}`
  try {
    // 分时接口与实时接口同域，并发时也可能超时，给更宽松的预算
    const json = await fetchJson(url, retries, timeoutMs, 12_000)
    const klines = json?.data?.klines ?? []
    if (!klines.length) return []

    // 解析 1 分钟数据，按 5 分钟聚合（取每 5 分钟末的累计值）
    const buckets = new Map() // "HH:MM" -> { time, mainNet, smallNet, superLargeNet }
    for (const line of klines) {
      if (!line) continue
      const parts = line.split(',')
      // "2026-12-01 09:31" -> time = "09:31"
      const datetime = parts[0] ?? ''
      const time = datetime.slice(11, 16) // HH:MM
      if (!time) continue
      const [hh, mm] = time.split(':').map(Number)
      // 向下取整到 5 分钟边界：09:31 -> 09:30, 09:35 -> 09:35
      const bucketMm = Math.floor(mm / INTRADAY_AGGREGATE_MINUTES) * INTRADAY_AGGREGATE_MINUTES
      const bucketKey = `${String(hh).padStart(2, '0')}:${String(bucketMm).padStart(2, '0')}`
      const point = {
        time: bucketKey,
        mainNet: Number(parts[1] ?? 0),
        smallNet: Number(parts[2] ?? 0),
        superLargeNet: Number(parts[5] ?? 0),
      }
      // 同一 5 分钟桶内，取最后一条（即最新累计值）
      buckets.set(bucketKey, point)
    }
    // 按时间升序排列
    const series = [...buckets.values()].sort((a, b) => a.time.localeCompare(b.time))
    intradayCache.set(secid, { date: todayStr, series })
    return series
  } catch {
    // 失败时返回缓存（若为当日），否则空数组
    if (cached && cached.date === todayStr) return cached.series
    return []
  }
}

/**
 * 判断今日是否交易日（周末直接 false；否则用历史最新日期判断）。
 */
const isTodayTradingDay = (latestDate) => {
  const today = new Date()
  const dayOfWeek = today.getDay()
  if (dayOfWeek === 0 || dayOfWeek === 6) return false
  if (!latestDate) return false

  const fmt = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const todayStr = fmt(today)
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  const yesterdayStr = fmt(yesterday)

  return latestDate === todayStr || latestDate === yesterdayStr
}

const loadCapitalFlow = async ({ retries, timeoutMs } = {}) => {
  // 实时资金流 + 资金流历史 + 成交额并发拉取，各自独立降级。
  const safe = async (p, fallback) => {
    try {
      return await p
    } catch {
      return fallback
    }
  }
  const amountIndices = INDICES.slice(0, 2)
  // fetchAmountHistory 是分时成交额的降级方案，单独加 1s 短超时，不阻塞主请求
  const amountHistoryPromise = Promise.all(
    amountIndices.map((idx) =>
      Promise.race([
        fetchAmountHistory(idx.secid, { retries: 1, timeoutMs: 1_000 }),
        new Promise((resolve) => setTimeout(() => resolve({ yesterday: null }), 1_000)),
      ]),
    ),
  ).catch(() => amountIndices.map(() => ({ yesterday: null })))
  const [todayListRaw, historyList, amountRealtime, amountTrendList, intradayList] = await Promise.all([
    safe(fetchRealtime({ retries, timeoutMs }), []),
    // 每个指数的历史数据独立降级：fetchHistory 内部已有缓存回退，
    // 再用 allSettled 确保单个指数异常不影响其他指数
    Promise.allSettled(
      INDICES.map((idx) => fetchHistory(idx.secid, { retries, timeoutMs })),
    ).then((results) =>
      results.map((r) =>
        r.status === 'fulfilled'
          ? r.value
          : { latestDate: '', today: null, yesterday: null, series: [] },
      ),
    ),
    safe(fetchAmountRealtime({ timeoutMs }), { sh: 0, sz: 0 }),
    safe(
      Promise.all(
        amountIndices.map((idx) =>
          fetchAmountTrend(idx.secid, { retries, timeoutMs }),
        ),
      ),
      amountIndices.map(() => null),
    ),
    // 分时资金流（5 分钟粒度）：独立降级，单个失败不影响其他
    Promise.allSettled(
      INDICES.map((idx) => fetchIntradayFlow(idx.secid, { retries, timeoutMs })),
    ).then((results) => results.map((r) => (r.status === 'fulfilled' ? r.value : []))),
  ])
  const amountHistoryList = await amountHistoryPromise

  // 判断今日是否交易日：优先用历史最新日期；若历史接口失败但实时有数据，也视为交易日
  const tradingDay =
    isTodayTradingDay(historyList[0]?.latestDate ?? '') ||
    (todayListRaw.length > 0 && todayListRaw.some((t) => t.mainNet !== 0)) ||
    amountRealtime.sh > 0 ||
    amountRealtime.sz > 0
  const yesterdayList = historyList.map((h) => h.yesterday)
  const todayHistoryList = historyList.map((h) => h.today)
  const amountYesterdayList = amountHistoryList.map((h) => h.yesterday)

  const trendToday = amountTrendList.reduce((s, t) => s + (t?.todayAmount || 0), 0)
  const trendYesterday = amountTrendList.reduce((s, t) => s + (t?.yesterdayAmount || 0), 0)
  // 成交额优先使用腾讯实时接口（稳定、口径为沪深全市场），
  // push2his 分时接口不稳定且深证成指仅含成分股，作为降级方案。
  const realtimeAmount = amountRealtime.sh + amountRealtime.sz
  const todayAmount = realtimeAmount > 0 ? realtimeAmount : trendToday
  // 昨日成交额优先用日K线全天口径，其次才用分时同时段对比。
  const historyYesterdayAmount =
    amountYesterdayList[0]?.amount != null && amountYesterdayList[1]?.amount != null
      ? Number(amountYesterdayList[0].amount) + Number(amountYesterdayList[1].amount)
      : null
  const yesterdayAmount = historyYesterdayAmount ?? (trendYesterday > 0 ? trendYesterday : null)

  // 今日资金流优先级：实时接口 > 历史日线今日 > 分时最后一个点（实时接口间歇性失败时的降级）
  // 注意：必须基于 INDICES 遍历，不能基于 todayListRaw（实时接口失败时为空数组，会导致 todayFlowList 也为空）
  const todayFlowList = INDICES.map((_, i) => {
    const t = todayListRaw[i]
    if (t) return t
    if (todayHistoryList[i]) return todayHistoryList[i]
    const intraday = intradayList[i]
    if (Array.isArray(intraday) && intraday.length > 0) {
      const last = intraday[intraday.length - 1]
      return { mainNet: last.mainNet, superLargeNet: last.superLargeNet, smallNet: last.smallNet }
    }
    return null
  })

  const indices = INDICES.map((idx, i) => {
    const quote = amountRealtime[idx.code] ?? {}
    return {
      code: idx.code,
      name: idx.name,
      price: quote.price ?? null,
      change: quote.change ?? null,
      changePct: quote.changePct ?? null,
      amount: quote.amount ?? null,
      today: tradingDay && todayFlowList[i]
        ? {
            mainNet: todayFlowList[i].mainNet,
            superLargeNet: todayFlowList[i].superLargeNet,
            smallNet: todayFlowList[i].smallNet,
          }
        : null,
      yesterday: yesterdayList[i]
        ? {
            date: yesterdayList[i].date,
            mainNet: yesterdayList[i].mainNet,
            superLargeNet: yesterdayList[i].superLargeNet,
            smallNet: yesterdayList[i].smallNet,
          }
        : null,
      // 近 N 个交易日资金流序列，供前端绘制曲线图
      series: Array.isArray(historyList[i]?.series) ? historyList[i].series : [],
      // 当日 5 分钟级资金流序列，供前端绘制分时图
      intradaySeries: Array.isArray(intradayList[i]) ? intradayList[i] : [],
    }
  })

  // 全市场合计 = 上证指数 + 深证成指（沪市全A股 + 深市全A股）。
  // 创业板指成分股已包含在深证成指中，沪深300成分股分散在上证/深证中，
  // 若四指数直接相加会严重重复计算（与东方财富「沪深两市」口径不符）。
  const marketTodayFlowList = todayFlowList.slice(0, 2)
  const marketYesterdayList = yesterdayList.slice(0, 2)
  const hasMarketTodayFlow = marketTodayFlowList.some((t) => t !== null)

  const sumField = (list, field) => {
    if (list.some((i) => !i || i[field] === null || i[field] === undefined)) return null
    return list.reduce((s, i) => s + Number(i[field]), 0)
  }
  const sumCombined = (list) => {
    // 合计净流入 = 主力 + 散户（小单）。
    // 注意：主力 = 超大单 + 大单，因此不能再把超大单加进去，否则重复计算。
    if (list.some((i) => !i || i.mainNet == null || i.smallNet == null)) return null
    return list.reduce((s, i) => s + Number(i.mainNet) + Number(i.smallNet), 0)
  }
  const marketTotal = {
    today: tradingDay
      ? {
          mainNet: hasMarketTodayFlow ? sumField(marketTodayFlowList, 'mainNet') : null,
          superLargeNet: hasMarketTodayFlow ? sumField(marketTodayFlowList, 'superLargeNet') : null,
          smallNet: hasMarketTodayFlow ? sumField(marketTodayFlowList, 'smallNet') : null,
          combined: hasMarketTodayFlow ? sumCombined(marketTodayFlowList) : null,
          amount: todayAmount,
        }
      : null,
    yesterday: {
      date: marketYesterdayList[0]?.date ?? '',
      mainNet: sumField(marketYesterdayList, 'mainNet'),
      superLargeNet: sumField(marketYesterdayList, 'superLargeNet'),
      smallNet: sumField(marketYesterdayList, 'smallNet'),
      combined: sumCombined(marketYesterdayList),
      amount: yesterdayAmount,
    },
  }

  const today = new Date()
  const value = {
    isTradingDay: tradingDay,
    date: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`,
    marketTotal,
    indices,
  }
  cache = { at: Date.now(), value }
  return value
}

export const queryCapitalFlow = async ({ force = false, retries, timeoutMs } = {}) => {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.value
  }
  if (!force && capitalFlowInFlight) return capitalFlowInFlight

  const request = loadCapitalFlow({ retries, timeoutMs })
  if (force) return request
  capitalFlowInFlight = request
  try {
    return await request
  } finally {
    if (capitalFlowInFlight === request) capitalFlowInFlight = null
  }
}

/** 板块代码：东财「BK + 4 位数字」，统一在 90 市场（如 银行 BK0475）。 */
const SECTOR_CODE_RE = /^BK\d{4}$/i

/**
 * 自选标的代码是否受支持：6 位股票/基金，或板块代码 BKxxxx。
 * 板块与个股资金流走同一东财接口、同一批字段。
 */
export const isTargetCode = (code) => {
  const raw = String(code ?? '').trim()
  return /^\d{6}$/.test(raw) || SECTOR_CODE_RE.test(raw)
}

/** 归一化标代码：板块转大写 BKxxxx，其余去掉非数字取前 6 位；非法返回空串。 */
export const normalizeTargetCode = (code) => {
  const raw = String(code ?? '').trim()
  if (SECTOR_CODE_RE.test(raw)) return raw.toUpperCase()
  const digits = raw.replace(/\D/g, '').slice(0, 6)
  return digits.length === 6 ? digits : ''
}

/**
 * 标的代码 → 东方财富 secid：
 * - 板块 BKxxxx → 90.BKxxxx（东财板块统一 90 市场）
 * - 沪市股票、5 开头 ETF 与沪 B 用 1.，其余用 0.
 */
const codeToSecid = (code) => {
  const raw = String(code).trim()
  if (SECTOR_CODE_RE.test(raw)) return `90.${raw.toUpperCase()}`
  const c = raw.replace(/\D/g, '').slice(0, 6)
  return `${c.startsWith('5') || c.startsWith('6') || c.startsWith('9') ? '1' : '0'}.${c}`
}

/** 6 位代码 → 腾讯行情符号：沪市（5/6/9）sh，北交所（4/8）bj，其余深市 sz。 */
const codeToTencentSymbol = (code) => {
  const c = String(code).replace(/\D/g, '').slice(0, 6)
  if (/^[569]/.test(c)) return `sh${c}`
  if (/^[48]/.test(c)) return `bj${c}`
  return `sz${c}`
}

/**
 * 按名称搜索 A 股与场内基金候选（东方财富搜索建议接口）。
 * 结果缓存 5 分钟；仅返回可交易的 A 股与场内基金，排除港股等同名标的。
 */
export const searchStocks = async (keyword) => {
  const input = String(keyword ?? '').trim().slice(0, 40)
  if (!input || /^\d{6}$/.test(input)) return { stocks: [] }

  const cached = stockSearchCache.get(input)
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.value

  const params = new URLSearchParams({
    input,
    type: '14',
    token: '7f1d3c5a7b9e2f4d6a8c0b1e3d5f7a9c',
    count: '10',
  })
  const json = await fetchJson(
    `https://searchapi.eastmoney.com/api/suggest/get?${params.toString()}`,
    2,
  )
  const data = json?.QuotationCodeTable?.Data ?? []
  const stocks = filterStockSuggestions(data)
  const value = { stocks }
  if (stockSearchCache.size > 200) stockSearchCache.clear()
  stockSearchCache.set(input, { at: Date.now(), value })
  return value
}

export const filterStockSuggestions = (data) =>
  data
    .filter((item) => {
      if (typeof item?.Name !== 'string') return false
      const code = String(item?.Code ?? '')
      const quoteId = String(item?.QuoteID ?? '')
      // 板块：东财搜索返回 Classify='BK'、Code='BKxxxx'、QuoteID='90.BKxxxx'
      if (item?.Classify === 'BK' && SECTOR_CODE_RE.test(code) && /^90\.BK\d{4}$/i.test(quoteId)) {
        return true
      }
      // A 股 / 场内基金
      return (
        ['AStock', 'Fund', '23'].includes(item?.Classify) &&
        /^\d{6}$/.test(code) &&
        /^[01]\.\d{6}$/.test(quoteId)
      )
    })
    .map((item) => ({
      code: String(item.Code),
      name: item.Name,
      category:
        item.Classify === 'BK' ? '板块' : item.Classify === 'Fund' ? 'ETF/基金' : 'A股',
    }))
    .filter((item, index, all) => all.findIndex((candidate) => candidate.code === item.code) === index)
    .slice(0, 10)

/**
 * 新浪个股资金流兜底源。
 *
 * 背景：东方财富 push2 接口按出口 IP 反爬，云主机（如阿里云）出口常被拒（502/空响应），
 * 导致整表资金流为空。新浪「历史成交分布」接口在云主机出口可达，且字段可完整映射到
 * 现有 UI：r0/r1/r2/r3 为超大/大/中/小单流入额，r0_net…r3_net 为对应净额，
 * 主力 = 超大单净额 + 大单净额，成交额 = 四类流入额之和。
 * 仅覆盖 6 位股票/ETF 代码；指数与板块代码新浪不提供。
 */
const SINA_FLOW_URL =
  'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_lscjfb'
/** 新浪兜底逐只请求的并发上限，控制对上游的压力 */
const SINA_FLOW_CONCURRENCY = Number(process.env.SINA_FLOW_CONCURRENCY || 6)
/** 单次最多兜底的标的数；批量过大（如收盘全量抓取）时跳过，避免打爆上游 */
const SINA_FLOW_MAX_CODES = Number(process.env.SINA_FLOW_MAX_CODES || 60)

const toNum = (value) =>
  value === undefined || value === null || value === '-' || value === ''
    ? null
    : Number.isFinite(Number(value))
      ? Number(value)
      : null

const round2 = (value) => Math.round(value * 100) / 100

const emptyStockItem = (code) => ({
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

/**
 * 资金流结果是否「整表无数据」：所有标的的资金流与价格都缺失。
 * 用于判断是否需要启用新浪兜底，口径与前端 hasStockFlowData 保持一致。
 */
const isEmptyStockResult = (value) =>
  !(value?.stocks ?? []).some((item) => item.mainNet !== null || item.price !== null)

/** 6 位代码 → 新浪符号：沪市（5/6/9）sh，北交所（4/8）bj，其余深市 sz。 */
const codeToSinaSymbol = (code) => {
  const c = String(code).replace(/\D/g, '').slice(0, 6)
  if (/^[569]/.test(c)) return `sh${c}`
  if (/^[48]/.test(c)) return `bj${c}`
  return `sz${c}`
}

/**
 * 新浪资金流单行 → UI 资金流项（不含名称/价格，由腾讯补齐）。纯函数，便于测试。
 * @param {string} code
 * @param {Record<string, string> | null | undefined} row
 * @returns {object | null}
 */
export const mapSinaFlowRow = (code, row) => {
  if (!row) return null
  const r0 = toNum(row.r0)
  const r1 = toNum(row.r1)
  const r2 = toNum(row.r2)
  const r3 = toNum(row.r3)
  const r0net = toNum(row.r0_net)
  const r1net = toNum(row.r1_net)
  const r2net = toNum(row.r2_net)
  const r3net = toNum(row.r3_net)
  // 成交额 = 四类买入额之和（与新浪 ratioamount 的分母一致）
  const gross = (r0 ?? 0) + (r1 ?? 0) + (r2 ?? 0) + (r3 ?? 0)
  const mainNet = r0net === null && r1net === null ? null : (r0net ?? 0) + (r1net ?? 0)
  const changeRatio = toNum(row.changeratio)
  return {
    code,
    name: null,
    price: toNum(row.trade),
    changePct: changeRatio === null ? null : round2(changeRatio * 100),
    mainNet,
    mainPct: mainNet !== null && gross > 0 ? round2((mainNet / gross) * 100) : null,
    superLargeNet: r0net,
    largeNet: r1net,
    mediumNet: r2net,
    smallNet: r3net,
  }
}

/**
 * 拉取单只标的最近一个交易日的新浪资金流。
 * 返回 { item, date }，date 为该行交易日（新浪为上一交易日 T-1）；失败返回 { item: null, date: null }。
 */
const fetchSinaStockFlow = async (code, { retries = 2, timeoutMs } = {}) => {
  const url = `${SINA_FLOW_URL}?page=1&num=1&sort=opendate&asc=0&daima=${codeToSinaSymbol(code)}`
  const json = await fetchJson(url, retries, timeoutMs)
  const row = Array.isArray(json) ? json[0] : null
  return { item: mapSinaFlowRow(code, row), date: row?.opendate ?? null }
}

/** 腾讯行情快照（GBK 编码），用于补齐名称、最新价与涨跌幅。 */
const fetchTencentSnapshot = async (codes, { timeoutMs } = {}) => {
  const map = new Map()
  const symbols = codes.map(codeToTencentSymbol)
  for (let index = 0; index < symbols.length; index += 60) {
    const chunk = symbols.slice(index, index + 60)
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs ?? UPSTREAM_TIMEOUT_MS)
      const res = await fetch(`https://qt.gtimg.cn/q=${chunk.join(',')}`, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' },
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (!res.ok) continue
      const buffer = Buffer.from(await res.arrayBuffer())
      let text
      try {
        // 腾讯行情为 GBK 编码，需按 GBK 解码，否则中文名称会乱码
        text = new TextDecoder('gbk').decode(buffer)
      } catch {
        text = buffer.toString('utf-8')
      }
      for (const line of text.split(';')) {
        const matched = /^v_(?:sh|sz|bj)(\d+)="(.*)"$/.exec(line.trim())
        if (!matched) continue
        const parts = matched[2].split('~')
        map.set(matched[1], {
          name: parts[1] || null,
          price: toNum(parts[3]),
          changePct: toNum(parts[32]),
        })
      }
    } catch {
      // 名称/价格缺失时前端显示「—」，不影响资金流兜底
    }
  }
  return map
}

/**
 * 新浪兜底：逐只拉资金流并用腾讯补名称/价格，仅覆盖 6 位股票/ETF。
 * 新浪资金流为上一交易日（T-1）收盘统计，故：
 * - 资金流（主力/四档净额、主力占比）用新浪的 T-1 值；
 * - 最新价/涨跌幅改用腾讯实时行情（服务器可达），避免整行数据滞后一天；
 * - 返回顶层带 flowStale/flowDate，供前端提示「资金流为上一交易日」。
 */
const fetchStocksFromSina = async (codes, { retries, timeoutMs } = {}) => {
  const targets = codes.filter((code) => !SECTOR_CODE_RE.test(code))
  const byCode = new Map()
  let flowDate = null
  if (targets.length > 0) {
    const [quotes, results] = await Promise.all([
      fetchTencentSnapshot(targets, { timeoutMs }),
      mapWithConcurrency(targets, SINA_FLOW_CONCURRENCY, (code) =>
        fetchSinaStockFlow(code, { retries, timeoutMs }).catch(() => null),
      ),
    ])
    targets.forEach((code, index) => {
      const result = results[index]
      const base = result?.item ?? emptyStockItem(code)
      if (!flowDate && result?.date) flowDate = result.date
      const quote = quotes.get(code) ?? {}
      byCode.set(code, {
        ...base,
        name: base.name ?? quote.name ?? null,
        // 价格/涨跌幅优先用腾讯实时行情，覆盖新浪的 T-1 收盘值
        price: quote.price ?? base.price ?? null,
        changePct: quote.changePct ?? base.changePct ?? null,
      })
    })
  }
  return {
    stocks: codes.map((code) => byCode.get(code) ?? emptyStockItem(code)),
    flowStale: true,
    flowDate,
  }
}

/**
 * 个股资金流：一次批量查询多只股票（东方财富 push2，与大盘资金流同源）。
 *
 * 返回每只的：
 * - 主力/超大单/大单/中单/小单净额（元）
 * - 主力净占比（%），以及最新价、涨跌幅
 *
 * 东方财富整表无数据（如云主机出口被反爬拒）时改用新浪兜底：资金流为上一交易日（T-1）
 * 数据，并在返回顶层标记 flowStale/flowDate；最新价/涨跌幅由腾讯实时行情补齐。
 * 接口异常或确实无数据时，对应字段返回 null（前端显示「—」）。
 * 结果按查询的股票组合缓存 30 秒。
 */
export const queryStockCapitalFlow = async (
  codes,
  { force = false, retries = 4, timeoutMs } = {},
) => {
  const uniq = [
    ...new Set(
      String(codes ?? '')
        .split(',')
        .map(normalizeTargetCode)
        .filter(Boolean),
    ),
  ].slice(0, MAX_STOCK_QUERY)
  if (uniq.length === 0) return { stocks: [] }

  const secids = uniq.map(codeToSecid).join(',')
  const hit = stockCache.get(secids)
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value
  const inFlight = stockInFlight.get(secids)
  if (inFlight) return inFlight

  const num = (v) => (v === undefined || v === null || v === '-' ? null : Number(v))
  const parseDiff = (diff) => {
    const map = new Map((diff ?? []).map((d) => [d.f12, d]))
    return uniq.map((code) => {
      const d = map.get(code)
      if (!d) {
        return {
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
        }
      }
      return {
        code,
        name: d.f14 ?? null,
        price: num(d.f2),
        changePct: num(d.f3),
        mainNet: num(d.f62),
        mainPct: num(d.f184),
        superLargeNet: num(d.f66),
        largeNet: num(d.f72),
        mediumNet: num(d.f78),
        smallNet: num(d.f84),
      }
    })
  }

  /**
   * 单只查询：用于批量失败时降级。
   * 东方财富 ulist.np/get 是「一粒老鼠屎」接口——secids 中只要有一个
   * 无效（如北交所代码、市场前缀错误），整批返回空。逐个查询可保证
   * 单只失败只影响自身，不污染整组。
   */
  const fetchSingle = async (code) => {
    const empty = () => ({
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
    try {
      const json = await fetchJson(
        'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2' +
          `&secids=${codeToSecid(code)}` +
          '&fields=f12,f14,f2,f3,f62,f184,f66,f72,f78,f84',
        Math.max(1, retries - 2),
        timeoutMs,
      )
      const d = (json?.data?.diff ?? []).find((x) => x.f12 === code)
      if (!d) return empty()
      return {
        code,
        name: d.f14 ?? null,
        price: num(d.f2),
        changePct: num(d.f3),
        mainNet: num(d.f62),
        mainPct: num(d.f184),
        superLargeNet: num(d.f66),
        largeNet: num(d.f72),
        mediumNet: num(d.f78),
        smallNet: num(d.f84),
      }
    } catch {
      return empty()
    }
  }

  const request = (async () => {
    let diff = []
    try {
      const json = await fetchJson(
        'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2' +
          `&secids=${secids}` +
          '&fields=f12,f14,f2,f3,f62,f184,f66,f72,f78,f84',
        retries,
        timeoutMs,
      )
      diff = json?.data?.diff ?? []
    } catch {
      diff = []
    }

    // 批量返回为空且标的 > 1：可能是某个无效 secid 污染整批，降级处理。
    // 降级分两步：
    //   1) 逐个请求，找出单只就能查到的标的；
    //   2) 对单只查不到的标的（如某些 ETF 仅批量接口返回数据），
    //      尝试与已知成功的标的配对批量请求，仍失败才返回 null。
    let value
    if (diff.length === 0 && uniq.length > 1) {
      const singleResults = await Promise.all(uniq.map(fetchSingle))
      const successCompanion = singleResults.find((s) => s.price !== null)?.code ?? null
      const failedCodes = uniq.filter((code, i) => singleResults[i].price === null)
      if (successCompanion && failedCodes.length > 0) {
        for (const code of failedCodes) {
          try {
            const json = await fetchJson(
              'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2' +
                `&secids=${codeToSecid(successCompanion)},${codeToSecid(code)}` +
                '&fields=f12,f14,f2,f3,f62,f184,f66,f72,f78,f84',
              Math.max(1, retries - 2),
              timeoutMs,
            )
            const d = (json?.data?.diff ?? []).find((x) => x.f12 === code)
            if (d) {
              const idx = uniq.indexOf(code)
              singleResults[idx] = {
                code,
                name: d.f14 ?? null,
                price: num(d.f2),
                changePct: num(d.f3),
                mainNet: num(d.f62),
                mainPct: num(d.f184),
                superLargeNet: num(d.f66),
                largeNet: num(d.f72),
                mediumNet: num(d.f78),
                smallNet: num(d.f84),
              }
            }
          } catch {
            // 保持单只失败的结果（null）
          }
        }
      }
      value = { stocks: singleResults }
    } else {
      value = { stocks: parseDiff(diff) }
    }

    // 东财整表无数据（云主机出口被反爬拒、或全体失败）时，改用新浪兜底。
    // 仅在结果全空且标的数可控时触发，避免与东财主路径争抢、也避免收盘全量抓取打爆上游。
    if (isEmptyStockResult(value) && uniq.length <= SINA_FLOW_MAX_CODES) {
      try {
        const fallback = await fetchStocksFromSina(uniq, {
          retries: Math.max(1, retries - 2),
          timeoutMs,
        })
        if (!isEmptyStockResult(fallback)) value = fallback
      } catch {
        // 兜底源也失败时保持东财的空结果
      }
    }

    if (stockCache.size > 200) stockCache.clear()
    stockCache.set(secids, { at: Date.now(), value })
    return value
  })()
  stockInFlight.set(secids, request)
  try {
    return await request
  } finally {
    if (stockInFlight.get(secids) === request) stockInFlight.delete(secids)
  }
}

/** 资金方向估算的滑动窗口（分钟） */
const DIRECTION_WINDOW = 15
/** 方向判定阈值：|归一强度| 大于该值才判为流入/流出，否则视为中性 */
const DIRECTION_THRESHOLD = 0.05
/** 资金方向估算缓存 */
const directionCache = new Map()

/** 拉取单只标的今日 1 分钟分时，解析为 { c, h, l, a } 序列（收盘/最高/最低/成交额）。 */
const fetchMinuteBars = async (secid, { retries = 4, timeoutMs } = {}) => {
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/trends2/get' +
    `?secid=${secid}` +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    '&iscr=0&ndays=1'
  const json = await fetchJson(url, retries, timeoutMs)
  const trends = json?.data?.trends ?? []
  const bars = []
  for (const line of trends) {
    const p = line.split(',')
    const c = Number(p[2])
    const h = Number(p[3])
    const l = Number(p[4])
    const a = Number(p[6])
    if (![c, h, l, a].every(Number.isFinite)) continue
    bars.push({ c, h, l, a })
  }
  return bars
}

/**
 * 腾讯 1 分钟 K 线兜底：东财 push2his 在部分网络环境被阻断（与 push2 同源问题），
 * 改用腾讯 m1 K 线（随 K 线模块同源、服务器可达）。返回按日期分组后「最近一个
 * 分时足量的交易日」的 bars；开盘前/盘初当日不足时回退到上一交易日。
 * 权重用成交量近似成交额：norm 为比值，单位常量会被约掉，结论等价。
 */
const fetchTencentMinuteBars = async (code, { retries = 2, timeoutMs } = {}) => {
  const symbol = codeToTencentSymbol(code)
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/kline/mkline?param=${symbol},m1,,320`
  const json = await fetchJson(url, retries, timeoutMs)
  const raw = json?.data?.[symbol]?.m1 ?? []
  const groups = new Map()
  for (const bar of raw) {
    const t = String(bar?.[0] ?? '')
    if (t.length < 12) continue
    const c = Number(bar[2])
    const h = Number(bar[3])
    const l = Number(bar[4])
    const a = Number(bar[5])
    if (![c, h, l, a].every(Number.isFinite)) continue
    const day = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`
    const bucket = groups.get(day)
    if (bucket) bucket.push({ c, h, l, a })
    else groups.set(day, [{ c, h, l, a }])
  }
  const days = [...groups.keys()].sort()
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const bars = groups.get(days[i])
    if (bars.length >= 10) return bars
  }
  return days.length ? (groups.get(days[days.length - 1]) ?? []) : []
}

/** CLV：收盘价在当根 K 线高低区间中的位置，[-1,1]。 */
export const clvOf = (bar) => {
  const range = bar.h - bar.l
  return range > 0 ? (bar.c - bar.l - (bar.h - bar.c)) / range : 0
}

/**
 * 窗口内按成交额归一的 CLV 压力分解。
 * inflowStrength/outflowStrength 分别在 [0,1]，norm = 流入压力 - 流出压力。
 */
export const windowPressure = (bars) => {
  let inflow = 0
  let outflow = 0
  let den = 0
  for (const b of bars) {
    const clv = clvOf(b)
    inflow += Math.max(clv, 0) * b.a
    outflow += Math.max(-clv, 0) * b.a
    den += b.a
  }
  return den > 0
    ? {
        norm: (inflow - outflow) / den,
        inflowStrength: inflow / den,
        outflowStrength: outflow / den,
        amount: den,
      }
    : {
        norm: null,
        inflowStrength: null,
        outflowStrength: null,
        amount: 0,
      }
}

export const classifyCapitalDirection = (norm) =>
  norm === null
    ? 'unknown'
    : norm > DIRECTION_THRESHOLD
      ? 'inflow'
      : norm < -DIRECTION_THRESHOLD
        ? 'outflow'
        : 'flat'

/**
 * 资金方向估算（实验性代理指标，非真实资金流）。
 *
 * 方法：用公开的 1 分钟分时数据，对每根 K 线计算 CLV（收盘在高低区间中的位置），
 * 以成交额加权后在全天窗口上归一，得到 [-1,1] 的「买卖压力」估计；>0 偏流入，<0 偏流出。
 * 同时给出最近 15 分钟窗口的动能，用于观察方向是否在延续。
 *
 * 说明：该指标来自聚合分时数据，不含逐笔 Level-2，无法识别拆单/暗盘资金，
 * 也不能预测涨跌；仅供内部观察「资金方向」的近似刻画。
 *
 * 返回：{ items: [{ code, direction, norm, inflowStrength, outflowStrength,
 *   recentNorm, recentInflowStrength, recentOutflowStrength, amount, bars }] }
 * 数据缺失时对应字段返回 null，direction 为 'unknown'。
 */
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

export const queryCapitalDirection = async (
  codes,
  { force = false, retries = 4, timeoutMs, concurrency = 6 } = {},
) => {
  const uniq = [
    ...new Set(
      String(codes ?? '')
        .split(',')
        .map(normalizeTargetCode)
        .filter(Boolean),
    ),
  ].slice(0, MAX_STOCK_QUERY)
  if (uniq.length === 0) return { items: [] }

  const key = uniq.join(',')
  const hit = directionCache.get(key)
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value
  const inFlight = directionInFlight.get(key)
  if (inFlight) return inFlight

  const request = (async () => {
    const items = await mapWithConcurrency(uniq, concurrency, async (code) => {
      let bars = []
      try {
        bars = await fetchMinuteBars(codeToSecid(code), { retries, timeoutMs })
      } catch {
        bars = []
      }
      // 腾讯兜底仅支持个股/基金代码（无板块符号），板块跳过以省一次无效请求。
      if (bars.length < 10 && !SECTOR_CODE_RE.test(code)) {
        try {
          const fallback = await fetchTencentMinuteBars(code, { timeoutMs })
          if (fallback.length >= 10) bars = fallback
        } catch {
          // 腾讯兜底也失败时保留东财的空结果
        }
      }
      if (bars.length < 10) {
        return {
          code,
          direction: 'unknown',
          norm: null,
          inflowStrength: null,
          outflowStrength: null,
          recentNorm: null,
          recentInflowStrength: null,
          recentOutflowStrength: null,
          amount: null,
          bars: bars.length,
        }
      }
      const { norm, inflowStrength, outflowStrength, amount } =
        windowPressure(bars)
      const {
        norm: recentNorm,
        inflowStrength: recentInflowStrength,
        outflowStrength: recentOutflowStrength,
      } = windowPressure(bars.slice(-DIRECTION_WINDOW))
      const direction = classifyCapitalDirection(norm)
      return {
        code,
        direction,
        norm,
        inflowStrength,
        outflowStrength,
        recentNorm,
        recentInflowStrength,
        recentOutflowStrength,
        amount,
        bars: bars.length,
      }
    })

    const value = { items }
    if (directionCache.size > 200) directionCache.clear()
    directionCache.set(key, { at: Date.now(), value })
    return value
  })()
  directionInFlight.set(key, request)
  try {
    return await request
  } finally {
    if (directionInFlight.get(key) === request) directionInFlight.delete(key)
  }
}
