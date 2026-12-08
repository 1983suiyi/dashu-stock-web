/**
 * 回测（最小验证）：月度 PB/PE 面板的评分 IC 与分层收益
 *
 * 目的：用可复现的历史数据，检验「三好学生评分」及其 PB / PE 分项
 * 是否与未来 1/3/6/12 个月的收益正相关，为方法有效性提供**统计证据**。
 *
 * 数据：东方财富数据中心 RPT_VALUEANALYSIS_DET 的月度历史快照
 *   - PB_MRQ（市净率）、PE_TTM（滚动市盈率）、CLOSE_PRICE（收盘价，未复权）
 *   - 每月取「该月首个交易日」的全市场横截面
 *
 * 评分：直接复用 src/lib/strategy.ts#scoreStocks，保证与线上口径完全一致。
 *   q = 1（默认 discount=1）→ PB 区间 [1,2]、PE 区间 [10,20]、涨幅区间 [0%,50%]
 *
 * 运行：node --experimental-strip-types scripts/backtest-pb-ic.mts
 *
 * 结果必须结合以下已知局限解读（详见 README「已知限制」）：
 *   1. 价格未复权：分红/送转会在「未来收益」与「一年内最低价」上引入偏差，
 *      已对每个（月份 × 期限）的收益做 1%/99% 缩尾，但无法完全消除；
 *   2. 一年内最低价用**月度收盘**采样，高于日线口径的真实低点 → 涨幅分略偏高；
 *   3. 存活偏差：面板只含当月在市的股票，退市后无未来收益，样本缺失；
 *   4. 快照口径：财务字段为当期快照（非 Point-in-Time），无法完全排除前视偏差；
 *   5. 未计交易成本、涨跌停不可成交、停牌等交易约束。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pbBand, peBand, scoreStocks } from '../src/lib/strategy.ts'
import type { StockRecord, StrategyConfig } from '../src/types.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CACHE_FILE = resolve(__dirname, '.cache/pb-panel.json')
const RESULT_FILE = resolve(__dirname, 'backtest-pb-ic-result.json')

/**
 * 与 src/data/stocks.ts#defaultConfig 保持一致。
 * 评分（totalScore）只依赖 discount，其余字段仅影响 eligible / notes，此处无关。
 * （stocks.ts 内部使用无扩展名 import，Node 无法直接加载，故在此内联。）
 */
const BACKTEST_CONFIG: StrategyConfig = {
  discount: 1,
  scoreThreshold: 200,
  minDividendYield: 1,
  debtMedianTolerance: 0.15,
  maxIndustryWeight: 0.03,
  maxEquityExposure: 0.6667,
  klineDays: 1100,
}

const START_YEAR = 2018
const HORIZONS = [1, 3, 6, 12] as const
const WINSOR = [0.01, 0.99] as const
/** 单月样本过少时统计无意义，直接跳过 */
const MIN_STOCKS_PER_MONTH = 200
const TRAILING_MONTHS = 12
const DECILES = 10

/** [code, pb, pe, close] */
type PanelRow = [string, number | null, number | null, number | null]
type MonthSnapshot = { tradeDate: string; rows: PanelRow[] }
type PanelCache = Record<string, MonthSnapshot>

const pad2 = (n: number) => String(n).padStart(2, '0')

const httpGetJson = (url: string): Promise<any> =>
  new Promise((res, rej) => {
    https
      .get(
        url,
        { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' } },
        (response) => {
          let data = ''
          response.on('data', (chunk) => (data += chunk))
          response.on('end', () => {
            try {
              res(JSON.parse(data))
            } catch (error) {
              rej(error)
            }
          })
        },
      )
      .on('error', rej)
  })

/** 拉取某月前 7 天的全市场快照，取该窗口内最早交易日的横截面 */
const fetchMonthSnapshot = async (year: number, month: number): Promise<MonthSnapshot | null> => {
  const from = `${year}-${pad2(month)}-01`
  const to = `${year}-${pad2(month)}-07`
  const filter = `(TRADE_DATE>='${from}')(TRADE_DATE<='${to}')`
  const url =
    'https://datacenter-web.eastmoney.com/api/data/v1/get' +
    '?reportName=RPT_VALUEANALYSIS_DET' +
    '&columns=SECURITY_CODE,TRADE_DATE,PB_MRQ,PE_TTM,CLOSE_PRICE' +
    '&pageNumber=1&pageSize=6000' +
    '&sortColumns=TRADE_DATE,SECURITY_CODE&sortTypes=1,1' +
    `&filter=${encodeURIComponent(filter)}`
  const json = await httpGetJson(url)
  const raw: any[] = json?.result?.data ?? []
  if (raw.length === 0) return null

  // 升序排列 → 首行即为窗口内最早的交易日
  const tradeDate = String(raw[0].TRADE_DATE).slice(0, 10)
  const rows: PanelRow[] = []
  for (const row of raw) {
    if (String(row.TRADE_DATE).slice(0, 10) !== tradeDate) continue
    const code = String(row.SECURITY_CODE ?? '')
    if (!/^\d{6}$/.test(code)) continue
    rows.push([
      code,
      numOrNull(row.PB_MRQ),
      numOrNull(row.PE_TTM),
      numOrNull(row.CLOSE_PRICE),
    ])
  }
  return { tradeDate, rows }
}

const numOrNull = (value: unknown): number | null => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const loadCache = async (): Promise<PanelCache> => {
  try {
    return JSON.parse(await readFile(CACHE_FILE, 'utf-8')) as PanelCache
  } catch {
    return {}
  }
}

/** 逐月补齐面板：已有缓存的月份不再重复请求 */
const buildPanel = async (): Promise<PanelCache> => {
  const cache = await loadCache()
  const now = new Date()
  const targets: string[] = []
  for (let y = START_YEAR; y <= now.getFullYear(); y++) {
    for (let m = 1; m <= 12; m++) {
      if (new Date(y, m - 1, 1) > now) break
      targets.push(`${y}-${pad2(m)}`)
    }
  }

  let fetched = 0
  for (const month of targets) {
    if (cache[month]) continue
    const [y, m] = month.split('-').map(Number)
    try {
      const snapshot = await fetchMonthSnapshot(y, m)
      if (snapshot) cache[month] = snapshot
      else cache[month] = { tradeDate: '', rows: [] }
    } catch (error) {
      console.error(`[backtest] ${month} 拉取失败:`, (error as Error).message)
      continue
    }
    fetched += 1
    if (fetched % 12 === 0) {
      await mkdir(dirname(CACHE_FILE), { recursive: true })
      await writeFile(CACHE_FILE, JSON.stringify(cache))
      console.log(`[backtest] 已缓存 ${fetched} 个月（最新 ${month}）`)
    }
  }
  await mkdir(dirname(CACHE_FILE), { recursive: true })
  await writeFile(CACHE_FILE, JSON.stringify(cache))
  return cache
}

// ---------- 统计工具 ----------

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN)
const std = (xs: number[]) => {
  if (xs.length < 2) return NaN
  const m = mean(xs)
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1))
}
const percentileOf = (sortedAsc: number[], p: number) => {
  if (sortedAsc.length === 0) return NaN
  const idx = (sortedAsc.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo)
}
/** 平均秩（并列取均值） */
const rank = (xs: number[]) => {
  const order = xs.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0])
  const ranks = new Array(xs.length).fill(0)
  let i = 0
  while (i < order.length) {
    let j = i
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1
    const avg = (i + j) / 2 + 1
    for (let k = i; k <= j; k += 1) ranks[order[k][1]] = avg
    i = j + 1
  }
  return ranks
}
const pearson = (xs: number[], ys: number[]) => {
  const mx = mean(xs)
  const my = mean(ys)
  let num = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < xs.length; i += 1) {
    const a = xs[i] - mx
    const b = ys[i] - my
    num += a * b
    dx += a * a
    dy += b * b
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : NaN
}
/** 秩相关（Spearman） */
const spearman = (xs: number[], ys: number[]) => pearson(rank(xs), rank(ys))

const winsorize = (xs: number[], [lo, hi]: readonly [number, number]) => {
  const sorted = [...xs].sort((a, b) => a - b)
  const lower = percentileOf(sorted, lo)
  const upper = percentileOf(sorted, hi)
  return { lower, upper }
}

// ---------- 主流程 ----------

type ScoreRow = {
  score: number
  pbScore: number
  peScore: number
  priceScore: number
  fwd: (number | null)[]
}

/**
 * 评分变体：用于对比「PB 分单独」与「移除 PE」的差异。
 * pick 返回该变体下排序用的分数；各变体量纲不同，故一律用
 * 秩相关 IC 与分位（而非绝对分数阈值）做横向对比。
 */
const VARIANTS: { key: string; label: string; pick: (r: ScoreRow) => number }[] = [
  { key: 'total', label: 'PB+PE+涨幅(现行)', pick: (r) => r.score },
  { key: 'pbOnly', label: 'PB 分单独', pick: (r) => r.pbScore },
  { key: 'pbGain', label: 'PB+涨幅(移除PE)', pick: (r) => r.pbScore + r.priceScore },
  { key: 'pbPe', label: 'PB+PE(移除涨幅)', pick: (r) => r.pbScore + r.peScore },
]

const main = async () => {
  console.log(`[backtest] 构建月度 PB/PE 面板（${START_YEAR} 起）...`)
  const [pbLo, pbHi] = pbBand(BACKTEST_CONFIG.discount)
  const [peLo, peHi] = peBand(BACKTEST_CONFIG.discount)
  console.log(
    `[backtest] 评分口径：PB ∈ [${pbLo}, ${pbHi}]、PE ∈ [${peLo}, ${peHi}]、涨幅 ∈ [0%, 50%]`,
  )
  const cache = await buildPanel()
  const months = Object.keys(cache)
    .filter((m) => cache[m].rows.length > 0)
    .sort()

  // 按月份序列展开为逐月横截面：code -> 值
  const closeByMonth: Map<string, number>[] = []
  const pbByMonth: Map<string, number>[] = []
  const peByMonth: Map<string, number>[] = []
  for (const month of months) {
    const close = new Map<string, number>()
    const pb = new Map<string, number>()
    const pe = new Map<string, number>()
    for (const [code, p, e, c] of cache[month].rows) {
      if (c !== null && c > 0) close.set(code, c)
      if (p !== null && p > 0) pb.set(code, p)
      if (e !== null && e > 0) pe.set(code, e)
    }
    closeByMonth.push(close)
    pbByMonth.push(pb)
    peByMonth.push(pe)
  }

  console.log(
    `[backtest] 面板区间 ${months[0]} ~ ${months[months.length - 1]}，共 ${months.length} 个月`,
  )

  // 逐月构建评分，并记录各期限未来收益
  const monthlyRecords: { month: string; records: ScoreRow[] }[] = []
  for (let i = TRAILING_MONTHS - 1; i < months.length; i += 1) {
    const stocks: StockRecord[] = []
    for (const [code, close] of closeByMonth[i]) {
      const pb = pbByMonth[i].get(code)
      const pe = peByMonth[i].get(code)
      if (pb === undefined || pe === undefined) continue
      // 要求在面板中存在满 12 个月，避免新股与数据缺口干扰
      if (!closeByMonth[i - (TRAILING_MONTHS - 1)].has(code)) continue
      let low1y = Infinity
      for (let j = i - (TRAILING_MONTHS - 1); j <= i; j += 1) {
        const c = closeByMonth[j].get(code)
        if (c !== undefined && c > 0) low1y = Math.min(low1y, c)
      }
      if (!Number.isFinite(low1y) || low1y <= 0) continue
      stocks.push(makeStock(code, pb, pe, close, low1y))
    }
    if (stocks.length < MIN_STOCKS_PER_MONTH) continue

    // 注意：scoreStocks 会按总分重排序，必须用 code 回查，不能用下标对齐
    const scored = scoreStocks(stocks, BACKTEST_CONFIG)
    const records: ScoreRow[] = []
    for (const row of scored) {
      if (row.pbScore === null || row.peScore === null || row.priceScore === null) continue
      const code = row.code
      const fwd = HORIZONS.map((k) => {
        const target = closeByMonth[i + k]?.get(code)
        if (target === undefined) return null
        const base = closeByMonth[i].get(code)
        if (base === undefined || base <= 0) return null
        return target / base - 1
      })
      records.push({
        score: row.totalScore,
        pbScore: row.pbScore,
        peScore: row.peScore,
        priceScore: row.priceScore,
        fwd,
      })
    }
    monthlyRecords.push({ month: months[i], records })
  }

  if (monthlyRecords.length === 0) {
    console.error('[backtest] 可用月份为 0，无法统计。')
    return
  }

  // 每个（月份 × 期限）缩尾，消除未复权价格在极端个例上的失真
  const winsorBounds: Map<string, { lower: number; upper: number }>[] = HORIZONS.map(() => new Map())
  for (const { month, records } of monthlyRecords) {
    HORIZONS.forEach((_, h) => {
      const values = records.map((r) => r.fwd[h]).filter((v): v is number => v !== null)
      if (values.length < MIN_STOCKS_PER_MONTH) return
      winsorBounds[h].set(month, winsorize(values, WINSOR))
    })
  }
  const clip = (v: number | null, h: number, month: string) => {
    if (v === null) return null
    const bounds = winsorBounds[h].get(month)
    if (!bounds) return v
    return Math.min(bounds.upper, Math.max(bounds.lower, v))
  }

  // ---------- IC ----------
  type IcStat = { mean: number; std: number; ir: number; t: number; positive: number; months: number }
  const icFor = (pick: (r: ScoreRow) => number, h: number): IcStat => {
    const ics: number[] = []
    for (const { month, records } of monthlyRecords) {
      const pairs: [number, number][] = []
      for (const r of records) {
        const y = clip(r.fwd[h], h, month)
        if (y === null) continue
        pairs.push([pick(r), y])
      }
      if (pairs.length < MIN_STOCKS_PER_MONTH) continue
      const ic = spearman(pairs.map((p) => p[0]), pairs.map((p) => p[1]))
      if (Number.isFinite(ic)) ics.push(ic)
    }
    const m = mean(ics)
    const s = std(ics)
    return {
      mean: m,
      std: s,
      ir: s > 0 ? m / s : NaN,
      t: s > 0 ? (m / s) * Math.sqrt(ics.length) : NaN,
      positive: ics.length ? ics.filter((v) => v > 0).length / ics.length : NaN,
      months: ics.length,
    }
  }

  // ---------- 分层收益 ----------
  /** 按变体分数十等分，返回各等分的全样本平均收益（D1 最低分 → D10 最高分） */
  const decileMeans = (pick: (r: ScoreRow) => number, h: number) => {
    const perDecile: number[][] = Array.from({ length: DECILES }, () => [])
    for (const { month, records } of monthlyRecords) {
      const rows = records
        .map((r) => ({ score: pick(r), y: clip(r.fwd[h], h, month) }))
        .filter((r): r is { score: number; y: number } => r.y !== null)
      if (rows.length < MIN_STOCKS_PER_MONTH) continue
      rows.sort((a, b) => a.score - b.score)
      for (let d = 0; d < DECILES; d += 1) {
        const start = Math.floor((d * rows.length) / DECILES)
        const end = Math.floor(((d + 1) * rows.length) / DECILES)
        const slice = rows.slice(start, end).map((r) => r.y)
        if (slice.length) perDecile[d].push(mean(slice))
      }
    }
    return perDecile.map(mean)
  }

  /** 分层单调性：十等分序号（1..10）与平均收益的秩相关，越接近 1 越单调递增 */
  const monotonicity = (pick: (r: ScoreRow) => number, h: number) =>
    spearman(
      Array.from({ length: DECILES }, (_, i) => i + 1),
      decileMeans(pick, h),
    )

  /** 绝对分数阈值组（仅对 300 制变体有意义，如总分 > 200） */
  const thresholdStats = (pick: (r: ScoreRow) => number, h: number, cutoff: number) => {
    const group: number[] = []
    const all: number[] = []
    for (const { month, records } of monthlyRecords) {
      for (const r of records) {
        const y = clip(r.fwd[h], h, month)
        if (y === null) continue
        all.push(y)
        if (pick(r) > cutoff) group.push(y)
      }
    }
    return {
      count: group.length,
      mean: mean(group),
      marketMean: mean(all),
      excess: mean(group) - mean(all),
      winRate: group.length ? group.filter((v) => v > 0).length / group.length : NaN,
      marketWinRate: all.length ? all.filter((v) => v > 0).length / all.length : NaN,
    }
  }

  /** 分位组超额（跨变体可比）：每期取该变体分数最高的 q 比例，计算相对全市场的平均超额与胜率 */
  const topQuantileStats = (pick: (r: ScoreRow) => number, h: number, q: number) => {
    const excesses: number[] = []
    const groupReturns: number[] = []
    const marketReturns: number[] = []
    for (const { month, records } of monthlyRecords) {
      const rows = records
        .map((r) => ({ score: pick(r), y: clip(r.fwd[h], h, month) }))
        .filter((r): r is { score: number; y: number } => r.y !== null)
      if (rows.length < MIN_STOCKS_PER_MONTH) continue
      rows.sort((a, b) => b.score - a.score)
      const top = rows.slice(0, Math.max(1, Math.floor(rows.length * q))).map((r) => r.y)
      const market = rows.map((r) => r.y)
      excesses.push(mean(top) - mean(market))
      groupReturns.push(...top)
      marketReturns.push(...market)
    }
    return {
      periods: excesses.length,
      mean: mean(groupReturns),
      marketMean: mean(marketReturns),
      excess: mean(groupReturns) - mean(marketReturns),
      winRate: groupReturns.length ? groupReturns.filter((v) => v > 0).length / groupReturns.length : NaN,
      marketWinRate: marketReturns.length ? marketReturns.filter((v) => v > 0).length / marketReturns.length : NaN,
      positivePeriods: excesses.length ? excesses.filter((v) => v > 0).length / excesses.length : NaN,
    }
  }

  // ---------- 输出 ----------
  const pct = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(2)}%` : 'n/a')
  const n2 = (v: number) => (Number.isFinite(v) ? v.toFixed(3) : 'n/a')
  const signed = (v: number) =>
    Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : 'n/a'

  console.log('\n=== 评分变体 ===')
  VARIANTS.forEach((v) => console.log(`  ${v.key.padEnd(8)} ${v.label}`))

  // 1) IC 对比
  console.log('\n=== IC 对比（秩相关 IC 均值，括号内为 t 值；月数见末列）===')
  console.log('变体 | ' + HORIZONS.map((k) => `${k}月`).join(' | ') + ' | IC>0占比(12月) | 月数')
  for (const v of VARIANTS) {
    const cells = HORIZONS.map((k, h) => {
      const s = icFor(v.pick, h)
      return `${n2(s.mean)}(${n2(s.t)})`
    })
    const last = icFor(v.pick, HORIZONS.length - 1)
    console.log(`${v.label} | ${cells.join(' | ')} | ${pct(last.positive)} | ${last.months}`)
  }

  // 2) 十等分明细（12 月）
  console.log('\n=== 十等分平均收益（12 月，D1 最低分 → D10 最高分）===')
  console.log(
    '变体 | ' + Array.from({ length: DECILES }, (_, i) => `D${i + 1}`).join(' | ') + ' | D10-D1',
  )
  const decileByVariant: Record<string, Record<string, number[]>> = {}
  for (const v of VARIANTS) {
    const d = decileMeans(v.pick, HORIZONS.length - 1)
    decileByVariant[v.key] = { '12m': d }
    console.log(
      `${v.label} | ` +
        d.map((x) => pct(x).padStart(7)).join(' | ') +
        ` | ${signed(d[DECILES - 1] - d[0])}`,
    )
  }

  // 3) 分层价差与单调性
  console.log('\n=== 分层对比（D10-D1 价差 / 单调性 ρ，ρ→1 表示越单调递增）===')
  console.log('变体 | ' + HORIZONS.map((k) => `${k}月`).join(' | '))
  const monotonicityByVariant: Record<string, Record<string, number>> = {}
  const spreadByVariant: Record<string, Record<string, number>> = {}
  for (const v of VARIANTS) {
    const cells = HORIZONS.map((k, h) => {
      const d = decileMeans(v.pick, h)
      const mono = monotonicity(v.pick, h)
      monotonicityByVariant[v.key] = { ...(monotonicityByVariant[v.key] ?? {}), [`${k}m`]: mono }
      spreadByVariant[v.key] = { ...(spreadByVariant[v.key] ?? {}), [`${k}m`]: d[DECILES - 1] - d[0] }
      return `${signed(d[DECILES - 1] - d[0])}/${n2(mono)}`
    })
    console.log(`${v.label} | ${cells.join(' | ')}`)
  }

  // 4) 高分位组（前 20%）超额与胜率——跨变体可比
  const TOP_Q = 0.2
  console.log(`\n=== 高分位组（各变体前 ${TOP_Q * 100}%）超额收益 / 组胜率 ===`)
  console.log('变体 | ' + HORIZONS.map((k) => `${k}月`).join(' | '))
  const topQuantileByVariant: Record<string, Record<string, ReturnType<typeof topQuantileStats>>> = {}
  for (const v of VARIANTS) {
    const cells = HORIZONS.map((k, h) => {
      const s = topQuantileStats(v.pick, h, TOP_Q)
      topQuantileByVariant[v.key] = { ...(topQuantileByVariant[v.key] ?? {}), [`${k}m`]: s }
      return `${signed(s.excess)}/${pct(s.winRate)}`
    })
    console.log(`${v.label} | ${cells.join(' | ')}`)
  }

  // 5) 200 分门槛组（仅现行 300 制总分）
  console.log('\n=== 200 分门槛组（现行总分 > 200）===')
  console.log('期限 | 样本数 | 组均值 | 全市场均值 | 超额 | 组胜率 | 市场胜率')
  const thresholdByHorizon: Record<string, ReturnType<typeof thresholdStats>> = {}
  HORIZONS.forEach((k, h) => {
    const s = thresholdStats((r) => r.score, h, 200)
    thresholdByHorizon[`${k}m`] = s
    console.log(
      `${String(k).padStart(2)}月 | ${String(s.count).padStart(6)} | ${pct(s.mean).padStart(6)} | ${pct(s.marketMean).padStart(10)} | ${signed(s.excess).padStart(6)} | ${pct(s.winRate).padStart(6)} | ${pct(s.marketWinRate)}`,
    )
  })

  const result = {
    generatedAt: new Date().toISOString(),
    panel: {
      from: months[0],
      to: months[months.length - 1],
      months: months.length,
      scoredMonths: monthlyRecords.length,
    },
    variants: VARIANTS.map((v) => ({ key: v.key, label: v.label })),
    caveats: [
      '价格未复权，分红/送转带来偏差（已按 1%/99% 缩尾）',
      '一年内最低价用月度收盘采样，高于日线口径的真实低点',
      '面板仅含当月在市股票，退市后无未来收益，存在存活偏差',
      '财务字段为快照口径，非 Point-in-Time',
      '未计交易成本与涨跌停等交易约束',
      '各变体量纲不同，横向对比一律使用秩相关 IC 与分位，而非绝对分数阈值',
    ],
    byVariant: Object.fromEntries(
      VARIANTS.map((v) => [
        v.key,
        {
          label: v.label,
          ic: Object.fromEntries(HORIZONS.map((k, h) => [`${k}m`, icFor(v.pick, h)])),
          decileSpread: spreadByVariant[v.key],
          monotonicity: monotonicityByVariant[v.key],
          topQuantile: topQuantileByVariant[v.key],
          decileMeans12m: decileByVariant[v.key]?.['12m'],
        },
      ]),
    ),
    threshold200: thresholdByHorizon,
  }
  await writeFile(RESULT_FILE, JSON.stringify(result, null, 2))
  console.log(`\n[backtest] 结果已写入 ${RESULT_FILE}`)
}

const makeStock = (
  code: string,
  pb: number,
  pe: number,
  price: number,
  lowPrice1y: number,
): StockRecord => ({
  code,
  name: code,
  sector: '',
  industry: '',
  price,
  pb,
  pe,
  ps: null,
  roe: null,
  debtRatio: null,
  marketCap: null,
  dividendYield: null,
  goodwillRatio: null,
  pledgeRatio: null,
  operatingCashFlow: null,
  parentNetProfit: null,
  deductedNetProfit: null,
  highPrice1y: null,
  lowPrice1y,
  lowPrice3y: null,
  isST: false,
})

main().catch((error) => {
  console.error('[backtest] 运行失败:', error)
  process.exit(1)
})
