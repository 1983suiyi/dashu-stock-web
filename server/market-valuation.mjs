/**
 * 全市场 PB 月度序列（沪深全 A 估值监测口径）。
 *
 * 数据源与 pb-floor.mjs / industry-cycle.mjs 相同（东财 RPT_VALUEANALYSIS_DET），
 * 区别是这里不再按行业分组，而是把全市场个股聚合为一条「市场 PB」曲线：
 * - 主序列 weighted：市值加权 PB = Σ总市值 / Σ净资产（净资产 = 总市值 / PB）；
 * - 参考序列 median：全市场个股 PB 的中位数（规避超大市值个股主导曲线）。
 *
 * 为什么按月：日频全历史需要向数据源逐日拉 3000+ 次，成本高且易被限流；
 * 月度采样（每月最后一个交易日）在视觉上几乎一致，上游压力小。
 *
 * 首次访问无缓存时不会阻塞请求，而是后台构建并返回 building 进度，
 * 前端轮询刷新，保证低延迟。
 */
import https from 'node:https'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CACHE_FILE = resolve(__dirname, 'market-valuation-cache.json')
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 天
const START_YEAR = Number(process.env.MARKET_VALUATION_START_YEAR || 2014)
/** 单个月份请求的行数上限，需大于单日全市场个股数（当前约 5600） */
const PAGE_SIZE = 8000
/** 并发拉取的月份数，兼顾速度与上游压力 */
const MONTH_CONCURRENCY = Number(process.env.MARKET_VALUATION_CONCURRENCY || 4)

const BASE_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get'

const fetchJson = (url) =>
  new Promise((resolve, reject) => {
    https
      .get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://data.eastmoney.com/',
        },
      })
      .on('error', reject)
      .on('response', (res) => {
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          try {
            resolve(JSON.parse(data))
          } catch (error) {
            reject(error)
          }
        })
      })
  })

const median = (sorted) => {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid]
}

const round3 = (value) => Math.round(value * 1000) / 1000

const toIsoDate = (year, month, day) =>
  `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`

const monthEndOf = (monthStart) => {
  const year = Number(monthStart.slice(0, 4))
  const month = Number(monthStart.slice(5, 7))
  // Date.UTC 的 day=0 表示上个月最后一天，这里传入 month 即当月最后一天
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
}

const buildUrl = ({ columns, filter, pageSize, sortTypes }) =>
  `${BASE_URL}?reportName=RPT_VALUEANALYSIS_DET` +
  `&columns=${columns}` +
  '&pageNumber=1' +
  `&pageSize=${pageSize}` +
  `&sortColumns=TRADE_DATE&sortTypes=${sortTypes}` +
  `&filter=${encodeURIComponent(filter)}`

/** 探测数据源实际最早可用的交易日 */
const earliestTradeDate = async () => {
  try {
    const data = await fetchJson(
      buildUrl({
        columns: 'TRADE_DATE',
        filter: `(TRADE_DATE>='${START_YEAR}-01-01')`,
        pageSize: 1,
        sortTypes: 1,
      }),
    )
    const value = data.result?.data?.[0]?.TRADE_DATE
    return typeof value === 'string' ? value.slice(0, 10) : null
  } catch (error) {
    console.error('[market-valuation] 探测起始日期失败:', error.message)
    return null
  }
}

/** 生成自起算年月起、到当前月为止的每月 1 号列表 */
const generateMonthlyStarts = (startYear, startMonth) => {
  const months = []
  const now = new Date()
  let year = startYear
  let month = startMonth
  while (year < now.getFullYear() || (year === now.getFullYear() && month <= now.getMonth() + 1)) {
    months.push(toIsoDate(year, month, 1))
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
  }
  return months
}

/**
 * 取某月最后一个交易日的全市场估值行。
 *
 * 说明：该接口 pageSize 是「本次返回总行数」，一个月含 20 多个交易日会超限，
 * 因此依赖 sortColumns=TRADE_DATE & sortTypes=-1 让最新交易日排在最前，再按最新交易日过滤。
 * @returns {Promise<{ date: string, rows: unknown[] } | null>}
 */
const fetchMonthRows = async (monthStart) => {
  const filter = `(TRADE_DATE>='${monthStart}')(TRADE_DATE<='${monthEndOf(monthStart)}')`
  const data = await fetchJson(
    buildUrl({
      columns: 'PB_MRQ,TOTAL_MARKET_CAP,TRADE_DATE',
      filter,
      pageSize: PAGE_SIZE,
      sortTypes: -1,
    }),
  )
  const rows = data.result?.data || []
  if (rows.length === 0) return null

  const latest = rows[0].TRADE_DATE.slice(0, 10)
  const onLatest = rows.filter((row) => row.TRADE_DATE.slice(0, 10) === latest)
  return { date: latest, rows: onLatest }
}

/**
 * 把某日的全市场个股行聚合为市场 PB 指标。
 * @param {Array<{ PB_MRQ?: unknown, TOTAL_MARKET_CAP?: unknown }>} rows
 * @returns {{ weighted: number | null, median: number | null, count: number }}
 *   weighted 为市值加权 PB，median 为个股 PB 中位数，count 为有效样本数
 */
export const aggregateMarketPb = (rows) => {
  const pbs = []
  let capSum = 0
  let netAssetSum = 0

  for (const row of rows ?? []) {
    const pb = Number(row?.PB_MRQ)
    const cap = Number(row?.TOTAL_MARKET_CAP)
    if (!Number.isFinite(pb) || pb <= 0) continue
    if (!Number.isFinite(cap) || cap <= 0) continue
    pbs.push(pb)
    capSum += cap
    netAssetSum += cap / pb
  }

  if (pbs.length === 0 || netAssetSum <= 0) {
    return { weighted: null, median: null, count: 0 }
  }

  return {
    weighted: round3(capSum / netAssetSum),
    median: round3(median([...pbs].sort((a, b) => a - b))),
    count: pbs.length,
  }
}

/**
 * 全量构建市场 PB 月度序列。
 * @param {{ onProgress?: (done: number, total: number) => void }} [options]
 * @returns {Promise<{ dates: string[], weighted: (number|null)[], median: (number|null)[], count: number[] }>}
 */
export const buildMarketValuation = async ({ onProgress } = {}) => {
  const earliest = await earliestTradeDate()
  const startYear = earliest ? Number(earliest.slice(0, 4)) : START_YEAR
  const startMonth = earliest ? Number(earliest.slice(5, 7)) : 1
  const monthStarts = generateMonthlyStarts(startYear, startMonth)

  const results = new Array(monthStarts.length).fill(null)
  let cursor = 0
  let done = 0
  onProgress?.(0, monthStarts.length)

  const worker = async () => {
    while (cursor < monthStarts.length) {
      const index = cursor
      cursor += 1
      try {
        results[index] = await fetchMonthRows(monthStarts[index])
      } catch (error) {
        console.error(`[market-valuation] 拉取 ${monthStarts[index]} 失败:`, error.message)
      }
      done += 1
      onProgress?.(done, monthStarts.length)
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(MONTH_CONCURRENCY, monthStarts.length) }, () => worker()),
  )

  const dates = []
  const weighted = []
  const medianSeries = []
  const count = []
  for (const month of results) {
    if (!month || month.rows.length === 0) continue
    const agg = aggregateMarketPb(month.rows)
    if (agg.count === 0) continue
    dates.push(month.date)
    weighted.push(agg.weighted)
    medianSeries.push(agg.median)
    count.push(agg.count)
  }

  console.log(
    `[market-valuation] 构建完成：${dates.length} 个月（${dates[0] ?? '—'} ~ ${dates.at(-1) ?? '—'}）`,
  )
  return { dates, weighted, median: medianSeries, count }
}

let memoryCache = null
let memoryCacheTime = 0
/** 后台构建状态；为 null 表示当前没有在构建 */
let buildState = null

const isCacheStale = (cacheTime) => Date.now() - cacheTime > CACHE_TTL_MS

const loadCacheFromFile = async () => {
  try {
    const raw = await readFile(CACHE_FILE, 'utf-8')
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      Array.isArray(parsed.dates) &&
      Array.isArray(parsed.weighted) &&
      parsed.timestamp
    ) {
      return {
        dates: parsed.dates,
        weighted: parsed.weighted,
        median: Array.isArray(parsed.median) ? parsed.median : [],
        count: Array.isArray(parsed.count) ? parsed.count : [],
        timestamp: parsed.timestamp,
      }
    }
  } catch {
    // 无缓存或格式错误
  }
  return null
}

const saveCacheToFile = async (series) => {
  await writeFile(CACHE_FILE, JSON.stringify({ timestamp: Date.now(), ...series }))
}

const readyPayload = (series, cached) => ({
  status: 'ready',
  dates: series.dates,
  weighted: series.weighted,
  median: series.median,
  count: series.count,
  cached,
  timestamp: memoryCacheTime,
  months: series.dates.length,
  progress: null,
})

const buildingPayload = () => ({
  status: buildState?.error ? 'error' : 'building',
  dates: [],
  weighted: [],
  median: [],
  count: [],
  cached: false,
  timestamp: 0,
  months: 0,
  progress: buildState
    ? {
        done: buildState.done,
        total: buildState.total,
        startedAt: buildState.startedAt,
        error: buildState.error ?? null,
      }
    : null,
})

/** 启动一次后台构建（幂等：已在构建时不重复触发） */
const startBuild = () => {
  if (buildState) return
  buildState = { done: 0, total: 0, startedAt: Date.now(), error: null }
  void (async () => {
    try {
      const series = await buildMarketValuation({
        onProgress: (done, total) => {
          if (buildState) {
            buildState.done = done
            buildState.total = total
          }
        },
      })
      await saveCacheToFile(series)
      memoryCache = series
      memoryCacheTime = Date.now()
      buildState = null
    } catch (error) {
      if (buildState) buildState.error = error.message
      console.error('[market-valuation] 构建失败:', error.message)
    }
  })()
}

/**
 * 获取全市场 PB 月度序列。
 * - 有缓存：立即返回 ready；
 * - 无缓存：触发后台构建并返回 building（附进度），前端据此轮询。
 * @param {{ retry?: boolean }} [options] retry 为 true 时允许在失败后重新构建
 */
export const getMarketValuation = async ({ retry = false } = {}) => {
  if (retry && buildState?.error) buildState = null

  // 1. 内存缓存
  if (memoryCache && !isCacheStale(memoryCacheTime)) {
    return readyPayload(memoryCache, true)
  }

  // 2. 文件缓存
  const fileCache = await loadCacheFromFile()
  if (fileCache) {
    memoryCache = {
      dates: fileCache.dates,
      weighted: fileCache.weighted,
      median: fileCache.median,
      count: fileCache.count,
    }
    // 用文件自身的写入时间判定新旧，避免每次读取都重置 TTL
    memoryCacheTime = fileCache.timestamp
    if (!isCacheStale(memoryCacheTime)) {
      // 文件缓存有效
      return readyPayload(fileCache, true)
    }
    // 文件缓存过期：先返回旧数据，后台重建
    startBuild()
    return readyPayload(fileCache, true)
  }

  // 3. 无缓存：后台构建，返回 building
  startBuild()
  return buildingPayload()
}

/** 仅供测试/诊断：当前是否正在后台构建 */
export const getMarketValuationBuildState = () => (buildState ? { ...buildState } : null)
