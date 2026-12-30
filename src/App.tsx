import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defaultConfig, defaultMarketSnapshot, demoStocks } from './data/stocks'
import { downloadCsv, toCsv } from './lib/csv'
import {
  mergeWatchGroups,
  parseWatchGroupsCsv,
  serializeWatchGroupsCsv,
} from './lib/watch-groups-csv'
import { fetchStockByCode } from './lib/eastmoney'
import { normalizeIndustry } from './lib/industry'
import {
  applyKline,
  fetchIndexSnapshot,
  fetchKlines,
  toSymbol,
} from './lib/kline'
import {
  CYCLICAL_STRONG_THRESHOLD,
  classifyCyclical,
  computeCycleStats,
  formatMonth,
  scoreCyclicality,
} from './lib/cycle'
import { IndustryCycleChart } from './components/IndustryCycleChart'
import { MarketValuationSection } from './components/MarketValuationChart'
import { ValuationZoneBanner } from './components/ValuationZoneBanner'
import { StockValuationChart } from './components/StockValuationChart'
import { BullBearSection } from './components/BullBearSection'
import { CapitalFlowLineChart } from './components/CapitalFlowLineChart'
import { UserMenu } from './auth/UserMenu'
import { useSession } from './auth/session'
import { syncSave } from './auth/sync'
import { apiGet, apiSend } from './auth/api'
import { fetchMarketValuation } from './lib/market-valuation'
import {
  disablePush,
  enablePush,
  getPushState,
  isPushSupported,
  resyncPushSubscription,
  type PushState,
} from './lib/push'
import {
  buildAiHighlights,
  explainStockExclusion,
  summarizeIndustries,
  summarizePortfolioIndustries,
} from './lib/analytics'
import {
  INDEX_POSITION_BANDS,
  MAX_GOODWILL_RATIO,
  MAX_PLEDGE_RATIO,
  MAX_SCORE,
  MIN_CASH_TO_PROFIT_RATIO,
  PB_FLOOR_FAR_PCT,
  PB_FLOOR_NEAR_PCT,
  cashFlowRisk,
  computeMarketTemperature,
  deriveMarketSnapshot,
  matchesTripleLow,
  pbBand,
  peBand,
  pickIndexPositionBand,
  portfolioExposure,
  recommendPortfolio,
  riskPassed,
  scoreStocks,
  summarizeMarket,
  TRIPLE_LOW_PRESETS,
} from './lib/strategy'
import type { TripleLowTier } from './lib/strategy'
import type {
  DataSourceMeta,
  IndexSnapshot,
  MarketSnapshot,
  MarketTemperatureRecord,
  PortfolioHolding,
  CycleStats,
  IndustryCycleResponse,
  MarketValuationResponse,
  ScoredStock,
  StockRecord,
  StockValuationResponse,
  StrategyConfig,
} from './types'
import type { CyclicalityScore } from './lib/cycle'

const researchHighlights = [
  {
    title: '组合投资',
    detail:
      '用分层抽样替代单点押注：先覆盖行业，再在行业内找估值更低的样本企业。',
  },
  {
    title: '低估值建仓',
    detail:
      'PB 与 PE 各自映射成 0~100 分，只有在估值区间下沿才拿满分，价格越贵得分越低。',
  },
  {
    title: '长期持有',
    detail:
      '一年内最低价到现价的涨幅越低，得分越高，鼓励在价格低位而不是高位建仓。',
  },
  {
    title: '2/3 仓位上限',
    detail:
      '200 分门槛等于绝对胜算概率 66.67%，与 2/3 仓位约束同源，给极端行情留缓冲。',
  },
]

const csvHeaders = [
  'code',
  'name',
  'sector',
  'industry',
  'sourceIndustry',
  'price',
  'pb',
  'pe',
  'ps',
  'roe',
  'debtRatio',
  'dividendYield',
  'marketCap',
  'highPrice1y',
  'lowPrice1y',
  'lowPrice3y',
  'goodwillRatio',
  'pledgeRatio',
  'operatingCashFlow',
  'parentNetProfit',
  'deductedNetProfit',
  'isST',
]

type WorkspaceView =
  | 'overview'
  | 'realtime'
  | 'scores'
  | 'diagnosis'
  | 'portfolio'
  | 'portfolioSummary'
  | 'industries'
  | 'cycle'
  | 'valuation'
  | 'bullbear'
  | 'archives'
  | 'ai'

type ArchiveSnapshot = {
  id: string
  label: string
  createdAt: string
  stocks: StockRecord[]
  config: StrategyConfig
  market: MarketSnapshot
  dataMeta: DataSourceMeta | null
}

type HoldingImport = {
  code: string
  name: string
  weight: number | null
  costPrice: number | null
  /** 买入日期 YYYY-MM-DD，用于按持有时间确定卖出阈值（方案四） */
  buyDate: string | null
  source: 'manual' | 'csv'
}

type HoldingDetail = PortfolioHolding & {
  sector: string
  price: number | null
  pb: number | null
  pe: number | null
  costPrice: number | null
  buyDate: string | null
  parentNetProfit: number | null
  operatingCashFlow: number | null
  sourceLabel: string
  weightKnown: boolean
}

type CapitalEventType = '入金' | '出金' | '分红' | '取现'

type CycleSortKey =
  | 'score'
  | 'current'
  | 'floor'
  | 'percentile'
  | 'amplitude'
  | 'trend1y'

type CycleRow = {
  industry: string
  /** 命中的预置周期行业分组，未命中为 null */
  group: string | null
  stats: CycleStats
  score: CyclicalityScore
}

type CapitalEvent = {
  id: string
  date: string
  type: CapitalEventType
  amount: number
  note: string
}

/** 大数评分表可排序的列 */
type ScoreSortKey =
  | 'name'
  | 'industry'
  | 'holding'
  | 'score'
  | 'pb'
  | 'stockPbFloor'
  | 'pe'
  | 'price'
  | 'gain1y'
  | 'gain3y'
  | 'mine'
  | 'marketCap'
  | 'dividendYield'
  | 'pledgeRatio'
  | 'goodwillRatio'
  | 'debtRatio'
  | 'cashRatio'
  | 'eligible'

type SortDirection = 'asc' | 'desc'

/** 评分表范围：全部 / 三低池（通过筛选）/ 排雷通过 */
type ScoreScope = 'all' | 'eligible' | 'riskPassed'

/** 文本类列默认升序，数值类列默认降序 */
const TEXT_SORT_KEYS: ScoreSortKey[] = ['name', 'industry']

const ARCHIVE_STORAGE_KEY = 'dashu-workspace-archives'
const HOLDING_STORAGE_KEY = 'dashu-user-holdings'
const CASH_BALANCE_STORAGE_KEY = 'dashu-cash-balance'
const TOTAL_ASSETS_STORAGE_KEY = 'dashu-total-assets'
const CAPITAL_EVENTS_STORAGE_KEY = 'dashu-capital-events'
const INDEX_CACHE_KEY = 'dashu-index-snapshot'
const MARKET_TEMPERATURE_CACHE_KEY = 'dashu-market-temperature'

const navItems: Array<{ key: WorkspaceView; label: string }> = [
  { key: 'overview', label: '市场概况' },
  { key: 'realtime', label: '实时行情' },
  { key: 'scores', label: '大数评分' },
  { key: 'diagnosis', label: '个股诊断' },
  { key: 'portfolio', label: '持仓' },
  { key: 'portfolioSummary', label: '持仓汇总' },
  { key: 'industries', label: '细分行业' },
  { key: 'cycle', label: '周期行业' },
  { key: 'valuation', label: '市场估值' },
  { key: 'bullbear', label: '牛熊阶段' },
  { key: 'archives', label: '归档' },
  { key: 'ai', label: 'AI' },
]

const parseBoolean = (value: string) =>
  ['true', '1', 'yes', 'y', '是'].includes(value.trim().toLowerCase())

const splitCsvLine = (line: string) => {
  const cells: string[] = []
  let current = ''
  let inQuotes = false

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]

    if (char === '"') {
      const next = line[index + 1]
      if (inQuotes && next === '"') {
        current += '"'
        index += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }

    if (char === ',' && !inQuotes) {
      cells.push(current.trim())
      current = ''
      continue
    }

    current += char
  }

  cells.push(current.trim())
  return cells
}

/** 空单元格统一解析为 null，避免 Number('') = 0 污染估值判定 */
const parseNumberCell = (value: string): number | null => {
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

const parseLooseNumber = (value: string): number | null => {
  const trimmed = value.trim().replace(/,/g, '').replace(/%/g, '')
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * 宽松解析日期字符串，支持 2024-01-15 / 2024/1/15 / 2024年1月15日 / 20240115 等格式。
 * 返回 YYYY-MM-DD 字符串，无法解析时返回 null。
 */
const parseLooseDate = (value: string): string | null => {
  const trimmed = value.trim()
  if (!trimmed) return null

  // YYYY-MM-DD 或 YYYY/MM/DD 或 YYYY.MM.DD
  const m = trimmed.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    }
  }

  // 纯数字 YYYYMMDD
  const pure = trimmed.replace(/\D/g, '')
  if (pure.length === 8) {
    const y = Number(pure.slice(0, 4))
    const mo = Number(pure.slice(4, 6))
    const d = Number(pure.slice(6, 8))
    if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    }
  }

  // ISO Date 解析兜底
  const iso = new Date(trimmed)
  if (!Number.isNaN(iso.getTime())) {
    const y = iso.getFullYear()
    if (y >= 2000 && y <= 2100) {
      return `${y}-${String(iso.getMonth() + 1).padStart(2, '0')}-${String(iso.getDate()).padStart(2, '0')}`
    }
  }
  return null
}

const toRatio = (value: string): number | null => {
  const parsed = parseLooseNumber(value)
  if (parsed === null) return null
  if (parsed > 0 && parsed <= 1) return parsed
  if (parsed > 1 && parsed <= 100) return parsed / 100
  return null
}

const normalizeCode = (value: string) => {
  const matched = value.match(/\d{6}/)
  return matched ? matched[0] : ''
}

const headerIndexOf = (headers: string[], aliases: string[]) => {
  const normalizedAliases = aliases.map((item) => normalize(item))
  return headers.findIndex((header) =>
    normalizedAliases.includes(normalize(header.replace(/\uFEFF/g, ''))),
  )
}

const parseCsv = (text: string): StockRecord[] => {
  const rows = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  if (rows.length <= 1) return []

  const headers = splitCsvLine(rows[0])
  return rows.slice(1).map((row) => {
    const values = splitCsvLine(row)
    const get = (key: string) => values[headers.indexOf(key)] ?? ''
    const sourceIndustry = get('sourceIndustry') || get('industry')
    const { sector, industry } = normalizeIndustry(sourceIndustry)

    return {
      code: get('code'),
      name: get('name'),
      sector,
      industry,
      sourceIndustry,
      price: parseNumberCell(get('price')),
      pb: parseNumberCell(get('pb')),
      pe: parseNumberCell(get('pe')),
      ps: parseNumberCell(get('ps')),
      roe: parseNumberCell(get('roe')),
      debtRatio: parseNumberCell(get('debtRatio')),
      marketCap: parseNumberCell(get('marketCap')),
      dividendYield: parseNumberCell(get('dividendYield')),
      goodwillRatio: parseNumberCell(get('goodwillRatio')),
      pledgeRatio: parseNumberCell(get('pledgeRatio')),
      operatingCashFlow: parseNumberCell(get('operatingCashFlow')),
      parentNetProfit: parseNumberCell(get('parentNetProfit')),
      deductedNetProfit: parseNumberCell(get('deductedNetProfit')),
      highPrice1y: parseNumberCell(get('highPrice1y')),
      lowPrice1y: parseNumberCell(get('lowPrice1y')),
      lowPrice3y: parseNumberCell(get('lowPrice3y')),
      isST: parseBoolean(get('isST')),
    }
  })
}

const parseHoldingsCsv = (text: string): HoldingImport[] => {
  const rows = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  if (rows.length <= 1) return []

  const headers = splitCsvLine(rows[0])
  const codeIndex = headerIndexOf(headers, ['code', '代码', '证券代码', '股票代码'])
  if (codeIndex < 0) return []

  const nameIndex = headerIndexOf(headers, ['name', '名称', '证券名称', '股票名称'])
  const weightIndex = headerIndexOf(headers, [
    'weight',
    '仓位',
    '持仓占比',
    '持仓比例',
    '仓位占比',
    '权重',
    '目标权重',
  ])
  const costPriceIndex = headerIndexOf(headers, [
    'costprice',
    '成本价',
    '成本',
    '买入价',
    '买入均价',
    '成交均价',
  ])
  const marketValueIndex = headerIndexOf(headers, [
    '市值',
    '持仓市值',
    '参考市值',
    '证券市值',
    '最新市值',
  ])
  const buyDateIndex = headerIndexOf(headers, [
    'buydate',
    '买入日期',
    '建仓日期',
    '成交日期',
    '持股日期',
    '首次买入',
  ])

  const rawItems = rows
    .slice(1)
    .map((row) => splitCsvLine(row))
    .map((values) => ({
      code: normalizeCode(values[codeIndex] ?? ''),
      name: nameIndex >= 0 ? (values[nameIndex] ?? '').trim() : '',
      weight: weightIndex >= 0 ? toRatio(values[weightIndex] ?? '') : null,
      costPrice:
        costPriceIndex >= 0 ? parseLooseNumber(values[costPriceIndex] ?? '') : null,
      marketValue:
        marketValueIndex >= 0 ? parseLooseNumber(values[marketValueIndex] ?? '') : null,
      buyDate:
        buyDateIndex >= 0 ? parseLooseDate(values[buyDateIndex] ?? '') : null,
    }))
    .filter((item) => item.code)

  if (rawItems.length === 0) return []

  const hasDirectWeight = rawItems.some((item) => item.weight !== null)
  const totalMarketValue = rawItems.reduce(
    (sum, item) => sum + Math.max(0, item.marketValue ?? 0),
    0,
  )

  const grouped = new Map<string, HoldingImport>()
  for (const item of rawItems) {
    const existing = grouped.get(item.code)
    const derivedWeight =
      item.weight ??
      (!hasDirectWeight && totalMarketValue > 0 && item.marketValue !== null
        ? item.marketValue / totalMarketValue
        : null)

    if (existing) {
      grouped.set(item.code, {
        ...existing,
        name: existing.name || item.name,
        costPrice: existing.costPrice ?? item.costPrice,
        buyDate: existing.buyDate ?? item.buyDate,
        weight:
          existing.weight !== null && derivedWeight !== null
            ? existing.weight + derivedWeight
            : existing.weight ?? derivedWeight,
      })
      continue
    }

    grouped.set(item.code, {
      code: item.code,
      name: item.name,
      weight: derivedWeight,
      costPrice: item.costPrice,
      buyDate: item.buyDate,
      source: 'csv',
    })
  }

  return [...grouped.values()]
}

const fixed = (value: number | null, digits = 2) =>
  value === null ? '' : value.toFixed(digits)

const show = (value: number | null, digits = 2) =>
  value === null ? '—' : value.toFixed(digits)

const percent = (value: number | null, digits = 2) =>
  value === null ? '' : `${(value * 100).toFixed(digits)}`

const percentView = (value: number | null, digits = 1) =>
  value === null ? '—' : `${value.toFixed(digits)}%`

const gainView = (value: number | null, digits = 0) =>
  value === null ? '—' : `${(value * 100).toFixed(digits)}%`

const yi = (value: number | null, digits = 0) =>
  value === null ? '—' : (value / 1e8).toFixed(digits)

/** 以「亿」为单位展示金额（元 → 亿元），用于净利润等财报科目 */
const yiView = (value: number | null | undefined, digits = 2) =>
  value === null || value === undefined
    ? '—'
    : `${(value / 1e8).toFixed(digits)} 亿`

/**
 * 个股 PB 相对「行业 PB 底」的偏离分档：
 * 贴近底部（≤10%）为绿色，偏离 10%~20% 为黄色，≥20% 为红色。
 */
const pbFloorClass = (value: number | null) => {
  if (value === null) return 'pb-level'
  if (value >= PB_FLOOR_FAR_PCT) return 'pb-level pb-level-high'
  if (value > PB_FLOOR_NEAR_PCT) return 'pb-level pb-level-mid'
  return 'pb-level pb-level-low'
}

const pbFloorTitle = (stock: ScoredStock) => {
  if (stock.pbVsFloorPct === null || stock.industryPbFloor === null) {
    return '行业 PB 底缺失，暂无法比较'
  }
  return `距行业 PB 底 +${stock.pbVsFloorPct.toFixed(1)}%（${stock.industry} PB 底 ${stock.industryPbFloor.toFixed(2)}）`
}

/** 持仓操作建议类型 */
type HoldingActionType = 'reduce' | 'add' | 'loss' | 'normal' | 'unknown'

type HoldingActionStatus = {
  type: HoldingActionType
  /** 徽章文案 */
  label: string
  /** 悬浮/辅助说明 */
  detail: string
}

/**
 * 方案四：按持有时间确定减半卖出阈值（默认每年内生+外生价值增加 15%）。
 * 1年100%、2年130%、3年165%、4年204%、5年250%、6年302%。
 */
const schemeFourThreshold = (buyDate: string | null, today: Date): number | null => {
  if (!buyDate) return null
  const buy = new Date(buyDate)
  if (Number.isNaN(buy.getTime())) return null
  const years = (today.getTime() - buy.getTime()) / (365.25 * 24 * 3600 * 1000)
  if (years >= 6) return 302
  if (years >= 5) return 250
  if (years >= 4) return 204
  if (years >= 3) return 165
  if (years >= 2) return 130
  if (years >= 1) return 100
  return null
}

/**
 * 根据大数投资卖出法则计算持仓操作建议：
 * - 亏损警告：最新报告期归母净利润为负
 * - 减仓提醒：涨幅达到方案一(100%)/方案二(按买入PB)/方案四(按持有时间)中的最低阈值
 * - 补仓提醒：浮亏且当前 PB 低于买入估算 PB 且评分仍达标
 */
const computeHoldingAction = (
  item: HoldingDetail,
  scoreThreshold: number,
  today = new Date(),
): HoldingActionStatus => {
  // 亏损警告优先（三季报/年报连续亏损则注意）
  if (item.parentNetProfit !== null && item.parentNetProfit < 0) {
    return {
      type: 'loss',
      label: '亏损警告',
      detail: '最新报告期归母净利润为负，可考虑在年报前卖出',
    }
  }

  if (item.costPrice === null || item.price === null || item.costPrice <= 0 || item.price <= 0) {
    return {
      type: 'unknown',
      label: '数据不足',
      detail: '缺少成本价或现价，无法计算操作建议',
    }
  }

  const gainPct = ((item.price - item.costPrice) / item.costPrice) * 100

  // 估算买入时 PB：PB = 股价/每股净资产，假设每股净资产不变
  const buyPb =
    item.pb !== null && item.price > 0 ? item.pb * (item.costPrice / item.price) : null

  // 方案二：根据买入时估值确定卖出比例
  // 2倍PB买入→涨50%减半；1.5倍PB→涨75%；1倍PB→涨100%
  let scheme2Threshold = 100
  if (buyPb !== null) {
    if (buyPb >= 2) scheme2Threshold = 50
    else if (buyPb >= 1.5) scheme2Threshold = 75
    else scheme2Threshold = 100
  }

  // 方案四：按持有时间
  const scheme4 = schemeFourThreshold(item.buyDate, today)

  // 减仓阈值取各方案最保守值（方案一 100% 为兜底）
  const thresholds = [100, scheme2Threshold]
  if (scheme4 !== null) thresholds.push(scheme4)
  const reduceThreshold = Math.min(...thresholds)

  if (gainPct >= reduceThreshold) {
    const sources: string[] = []
    if (reduceThreshold === scheme2Threshold) sources.push(`方案二(${scheme2Threshold}%)`)
    if (scheme4 !== null && reduceThreshold === scheme4) sources.push(`方案四(${scheme4}%)`)
    if (reduceThreshold === 100 && sources.length === 0) sources.push('方案一(100%)')
    return {
      type: 'reduce',
      label: '建议减半卖出',
      detail: `当前涨幅 ${gainPct.toFixed(1)}% ≥ 阈值 ${reduceThreshold}%（${sources.join('、')}）`,
    }
  }

  // 补仓提醒：浮亏 + 估值更便宜 + 评分仍达标
  if (
    gainPct < 0 &&
    buyPb !== null &&
    item.pb !== null &&
    item.pb < buyPb &&
    item.score >= scoreThreshold
  ) {
    return {
      type: 'add',
      label: '可考虑补仓',
      detail: `浮亏 ${(-gainPct).toFixed(1)}%，当前 PB ${item.pb.toFixed(2)} 低于买入估算 PB ${buyPb.toFixed(2)}，评分仍达标`,
    }
  }

  // 接近阈值的提前提示（达到 80% 阈值时提醒关注）
  if (gainPct >= reduceThreshold * 0.8) {
    return {
      type: 'normal',
      label: '关注',
      detail: `当前涨幅 ${gainPct.toFixed(1)}%，距减半卖出阈值 ${reduceThreshold}% 还差 ${(reduceThreshold - gainPct).toFixed(1)}%`,
    }
  }

  return {
    type: 'normal',
    label: '持有',
    detail: `当前涨幅 ${gainPct.toFixed(1)}%，减半卖出阈值 ${reduceThreshold}%`,
  }
}

const actionBadgeClass = (type: HoldingActionType) => {
  switch (type) {
    case 'reduce':
      return 'action-badge action-reduce'
    case 'add':
      return 'action-badge action-add'
    case 'loss':
      return 'action-badge action-loss'
    case 'unknown':
      return 'action-badge action-unknown'
    default:
      return 'action-badge action-normal'
  }
}

/** 扫雷四项的结构化结果：资产负债率、商誉、股权质押、经营现金流 */
type RiskItem = {
  key: 'debt' | 'goodwill' | 'pledge' | 'cashflow'
  label: string
  /** 右侧展示值，如「正常」「+4.0pp」「56.3%」 */
  value: string
  /** 阈值与口径说明 */
  detail: string
  /** true=触发硬过滤, false=通过, null=数据缺失 */
  triggered: boolean | null
  /** 仅扣分（不剔除）时的扣分数，>0 表示该项拉低了扫雷宝分数 */
  penalty?: number
}

const getRiskItems = (stock: ScoredStock): RiskItem[] => {
  const items: RiskItem[] = []

  // 1. 资产负债率 vs 行业中位数宽容上限
  if (stock.debtRatio !== null && stock.industryDebtMedianLimit !== null) {
    const median = stock.industryDebtMedian ?? 0
    const deviation = stock.debtRatio - median
    items.push({
      key: 'debt',
      label: '资产负债率偏离同行业中位',
      value:
        stock.debtAboveIndustryMedian === true
          ? `${deviation >= 0 ? '+' : ''}${deviation.toFixed(1)}pp`
          : '正常',
      detail: `本公司 ${stock.debtRatio.toFixed(1)}%，行业中位 ${median.toFixed(1)}%（宽容上限 ${stock.industryDebtMedianLimit.toFixed(1)}%）`,
      triggered: stock.debtAboveIndustryMedian,
    })
  } else {
    items.push({
      key: 'debt',
      label: '资产负债率偏离同行业中位',
      value: '数据缺失',
      detail: '资产负债率或行业中位数缺失，暂无法判定',
      triggered: null,
    })
  }

  // 2. 商誉占净资产
  if (stock.goodwillRatio !== null) {
    items.push({
      key: 'goodwill',
      label: '商誉 / 净资产',
      value: `${stock.goodwillRatio.toFixed(1)}%`,
      detail: `商誉占净资产比例，阈值 ${MAX_GOODWILL_RATIO}%`,
      triggered: stock.goodwillRatio >= MAX_GOODWILL_RATIO,
    })
  } else {
    items.push({
      key: 'goodwill',
      label: '商誉 / 净资产',
      value: '数据缺失',
      detail: `阈值 ${MAX_GOODWILL_RATIO}%`,
      triggered: null,
    })
  }

  // 3. 股权质押比例
  if (stock.pledgeRatio !== null) {
    const dateNote = stock.pledgeDate
      ? `，数据日期 ${stock.pledgeDate}`
      : ''
    items.push({
      key: 'pledge',
      label: '股权质押比例',
      value: `${stock.pledgeRatio.toFixed(1)}%`,
      detail: `全部股东质押合计 / 总股本，阈值 ${MAX_PLEDGE_RATIO}%${dateNote}`,
      triggered: stock.pledgeRatio >= MAX_PLEDGE_RATIO,
    })
  } else {
    items.push({
      key: 'pledge',
      label: '股权质押比例',
      value: '数据缺失',
      detail: `阈值 ${MAX_PLEDGE_RATIO}%`,
      triggered: null,
    })
  }

  // 4. 经营现金流质量（仅扣分，不参与硬过滤）
  const cash = cashFlowRisk(stock.operatingCashFlow, stock.parentNetProfit)
  if (cash.operatingCashFlow === null) {
    items.push({
      key: 'cashflow',
      label: '经营现金流 / 归母净利润',
      value: '数据缺失',
      detail: `经营活动现金流净额与归母净利润取最新报告期；缺失时不计扣分`,
      triggered: null,
      penalty: 0,
    })
  } else if (cash.negative) {
    items.push({
      key: 'cashflow',
      label: '经营现金流 / 归母净利润',
      value: '经营现金流为负',
      detail: `经营活动现金流净额 ${yi(cash.operatingCashFlow)} 亿元，为负说明主营在失血；仅扣分不剔除`,
      triggered: false,
      penalty: cash.penalty,
    })
  } else {
    items.push({
      key: 'cashflow',
      label: '经营现金流 / 归母净利润',
      value: cash.ratio === null ? '不适用' : `${cash.ratio.toFixed(2)}`,
      detail:
        cash.ratio === null
          ? '归母净利润非正，现金含量不参与判定；经营现金流为正不扣分'
          : `现金含量阈值 ${MIN_CASH_TO_PROFIT_RATIO}，低于阈值按差额扣分；经营现金流净额 ${yi(cash.operatingCashFlow)} 亿元`,
      triggered: false,
      penalty: cash.penalty,
    })
  }

  return items
}

/**
 * 扫雷项的展示状态：is-danger=触发硬过滤，is-warn=仅扣分，is-unknown=数据缺失。
 * 「仅扣分」的项不计入剔除计数，避免与硬过滤口径混淆。
 */
const riskItemClass = (item: RiskItem) => {
  if (item.triggered === true) return 'is-danger'
  if (item.triggered === null) return 'is-unknown'
  return (item.penalty ?? 0) > 0 ? 'is-warn' : 'is-ok'
}

const riskItemIcon = (item: RiskItem) => {
  if (item.triggered === true) return '!'
  if (item.triggered === null) return '?'
  return (item.penalty ?? 0) > 0 ? '~' : '✓'
}

const riskItemValue = (item: RiskItem) =>
  (item.penalty ?? 0) > 0 ? `${item.value}（-${item.penalty} 分）` : item.value

/** 评分表排雷列的四字徽标 */
const RISK_DOT_LABELS: Record<RiskItem['key'], string> = {
  debt: '债',
  goodwill: '誉',
  pledge: '质',
  cashflow: '现',
}

/** 扫雷是否全部通过：复用 strategy.riskPassed（数据缺失按通过处理） */

/** 金融行业（银行/保险/证券/多元金融），大数投资原则不纳入组合 */
const FINANCIAL_KEYWORDS = ['银行', '保险', '证券', '多元金融', '非银金融', '金融服务']
const isFinancialStock = (stock: ScoredStock) =>
  FINANCIAL_KEYWORDS.some(
    (keyword) => stock.sector.includes(keyword) || stock.industry.includes(keyword),
  )

const normalize = (value: string) => value.trim().toLowerCase()
const todayText = () => new Date().toISOString().slice(0, 10)

type DailyMarketPayload = {
  stocks: StockRecord[]
  meta: DataSourceMeta | null
  status: string
  phase: string
  runDate: string | null
  failedCount: number
  retryAt: number | null
  lastError: string | null
  updatedAt: number | null
}

const DAILY_MARKET_STATUS_LABELS: Record<string, string> = {
  waiting: '等待每日定时任务',
  fetching_market: '正在拉取全市场财务与估值数据',
  fetching_klines: '正在补齐全市场 K 线',
  retry_wait: '失败项将在 5 分钟后自动重试',
  complete: '今日拉取完成',
  complete_with_errors: '重试后仍有数据失败',
  no_new_trading_day: '今日无新交易数据',
}

/** 上证指数快照缓存结构 */
const INDEX_REFRESH_INTERVAL_MS = 60_000
/** 资金流向刷新间隔（秒） */
const CAPITAL_FLOW_REFRESH_MS = 30_000

/** 沪深双创：参与资金总和聚合的指数 code（上证 + 深证 + 创业板） */
const HSCC_INDEX_CODES = ['000001', '399001', '399006']

type CapitalFlowItem = {
  mainNet: number
  superLargeNet: number
  smallNet: number
  combined: number
  amount: number
}

type CapitalFlowSeriesPoint = {
  date: string
  mainNet: number
  superLargeNet: number
  smallNet: number
}

type IntradayFlowPoint = {
  time: string
  mainNet: number
  superLargeNet: number
  smallNet: number
}

type CapitalFlowIndex = {
  code: string
  name: string
  price: number | null
  change: number | null
  changePct: number | null
  amount: number | null
  today: CapitalFlowItem | null
  yesterday: (CapitalFlowItem & { date: string }) | null
  series?: CapitalFlowSeriesPoint[]
  intradaySeries?: IntradayFlowPoint[]
}

type CapitalFlowTotal = {
  today: CapitalFlowItem | null
  yesterday: (CapitalFlowItem & { date: string }) | null
}

type CapitalFlowPayload = {
  isTradingDay: boolean
  date: string
  marketTotal: CapitalFlowTotal
  indices: CapitalFlowIndex[]
}

/** 个股资金流刷新间隔（与大盘资金流一致） */
const STOCK_FLOW_REFRESH_MS = 30_000
/** 「实时行情」页自选分组的本地存储键 */
const WATCH_GROUPS_KEY = 'dashu-realtime-watchgroups'
const WATCH_GROUP_DEVICE_ID_KEY = 'dashu-realtime-watch-device-id'
/** 「实时行情」页价格/涨跌幅提醒配置的本地存储键（随账号云同步） */
const WATCH_ALERTS_KEY = 'dashu-realtime-watch-alerts'
/** 提醒触发记录：记录当天已提醒过的条件，仅存本地，每个条件当天只提醒一次 */
const WATCH_ALERT_STATE_KEY = 'dashu-realtime-watch-alert-state'
/** 旧版扁平自选列表的存储键（仅用于迁移） */
const REALTIME_WATCHLIST_KEY = 'dashu-realtime-watchlist'
/** 系统分组：收纳尚未分配到命名标签的标的 */
const UNASSIGNED_GROUP_ID = '__unassigned__'
/** 每个分组最多容纳的股票数 */
const MAX_GROUP_STOCKS = 15

type StockCapitalFlowItem = {
  code: string
  name: string | null
  price: number | null
  changePct: number | null
  mainNet: number | null
  mainPct: number | null
  superLargeNet: number | null
  largeNet: number | null
  mediumNet: number | null
  smallNet: number | null
}

type StockCapitalFlowPayload = {
  stocks: StockCapitalFlowItem[]
  /** 资金流为上一交易日（T-1）数据时为 true（服务端新浪兜底），供前端提示 */
  flowStale?: boolean
  /** T-1 资金流对应的交易日，如 '2026-12-29' */
  flowDate?: string | null
}

/** 价格/涨跌幅提醒：每个标的可同时设置多个条件，null 表示不启用 */
type WatchAlert = {
  /** 目标价：最新价涨到或高于该价时提醒 */
  targetPriceUp: number | null
  /** 目标价：最新价跌到或低于该价时提醒 */
  targetPriceDown: number | null
  /** 当日涨幅达到该百分比（含）时提醒，如 5 表示 +5% */
  gainPct: number | null
  /** 当日跌幅达到该百分比（含）时提醒，如 3 表示 -3%，此处存正数 */
  lossPct: number | null
}

/** 提醒条件字段名 */
type AlertFieldKey = 'targetPriceUp' | 'targetPriceDown' | 'gainPct' | 'lossPct'

/** 按标的代码索引的提醒配置 */
type WatchAlertMap = Record<string, WatchAlert>

/** 提醒触发记录：按交易日重置，同一条件当天只触发一次 */
type AlertFiredState = {
  date: string
  fired: Record<string, Partial<Record<AlertFieldKey, true>>>
}

/** 提醒设置弹层中的输入草稿（字符串便于受控输入） */
type AlertDraft = Record<AlertFieldKey, string>

/** 页内浮层提醒卡片 */
type PriceAlertToast = {
  id: string
  title: string
  body: string
}

/** 资金方向估算方向枚举 */
type CapitalDirectionKind = 'inflow' | 'outflow' | 'flat' | 'unknown'

type CapitalDirectionItem = {
  code: string
  direction: CapitalDirectionKind
  norm: number | null
  inflowStrength: number | null
  outflowStrength: number | null
  recentNorm: number | null
  recentInflowStrength: number | null
  recentOutflowStrength: number | null
  amount: number | null
  bars: number
}

type CapitalDirectionPayload = {
  items: CapitalDirectionItem[]
}

const directionLabel: Record<CapitalDirectionKind, string> = {
  inflow: '偏流入',
  outflow: '偏流出',
  flat: '中性',
  unknown: '—',
}

type StockSearchCandidate = {
  code: string
  name: string
  category: string
}

type WatchGroup = {
  id: string
  name: string
  codes: string[]
}

const createWatchGroup = (index: number, name = `分组 ${index}`): WatchGroup => ({
  id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  name,
  codes: [],
})

const withUnassignedGroup = (groups: WatchGroup[]): WatchGroup[] => {
  const unassigned = groups.find((group) => group.id === UNASSIGNED_GROUP_ID)
  const legacyDefault =
    groups.find((group) => group.id === 'default') ??
    (groups[0]?.id !== UNASSIGNED_GROUP_ID && groups[0]?.name.trim() === '分组 1'
      ? groups[0]
      : undefined)
  const codes = [
    ...new Set([...(unassigned?.codes ?? []), ...(legacyDefault?.codes ?? [])]),
  ]
  return [
    { id: UNASSIGNED_GROUP_ID, name: '未分组', codes },
    ...groups.filter(
      (group) => group.id !== UNASSIGNED_GROUP_ID && group !== legacyDefault,
    ),
  ]
}

/** 读取旧版扁平自选列表（用于迁移到分组） */
const loadLegacyWatchlist = (): string[] => {
  try {
    const raw = localStorage.getItem(REALTIME_WATCHLIST_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((c): c is string => typeof c === 'string')
      : []
  } catch {
    return []
  }
}

const loadWatchGroups = (): WatchGroup[] => {
  try {
    const raw = localStorage.getItem(WATCH_GROUPS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        const groups = parsed
          .filter((g): g is Record<string, unknown> => !!g && typeof g === 'object')
          .map((g) => {
            const id = String(g.id ?? '')
            const codes = Array.isArray(g.codes)
              ? g.codes.filter((c): c is string => typeof c === 'string')
              : []
            return {
              id,
              name: id === UNASSIGNED_GROUP_ID ? '未分组' : String(g.name ?? '分组'),
              codes:
                id === UNASSIGNED_GROUP_ID ? codes : codes.slice(0, MAX_GROUP_STOCKS),
            }
          })
          .filter((g) => g.id !== '')
        if (groups.length > 0) return withUnassignedGroup(groups)
      }
    }
  } catch {
    // 解析失败时回退到默认分组
  }
  // 无分组数据：用旧版自选列表初始化第一个分组
  return withUnassignedGroup([
    { id: 'default', name: '分组 1', codes: loadLegacyWatchlist() },
  ])
}

const loadWatchGroupDeviceId = () => {
  try {
    const saved = localStorage.getItem(WATCH_GROUP_DEVICE_ID_KEY)
    if (saved) return saved
    const created =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
    localStorage.setItem(WATCH_GROUP_DEVICE_ID_KEY, created)
    return created
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
  }
}

/** 本地日历日 YYYY-MM-DD，用于重置「当日只提醒一次」的触发记录 */
const localDateKey = () => {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** 空提醒草稿 */
const emptyAlertDraft = (): AlertDraft => ({
  targetPriceUp: '',
  targetPriceDown: '',
  gainPct: '',
  lossPct: '',
})

/** 提醒配置 → 输入草稿 */
const alertToDraft = (alert: WatchAlert | undefined): AlertDraft => ({
  targetPriceUp: alert?.targetPriceUp != null ? String(alert.targetPriceUp) : '',
  targetPriceDown: alert?.targetPriceDown != null ? String(alert.targetPriceDown) : '',
  gainPct: alert?.gainPct != null ? String(alert.gainPct) : '',
  lossPct: alert?.lossPct != null ? String(alert.lossPct) : '',
})

/** 是否配置了至少一个提醒条件 */
const hasAnyAlert = (alert: WatchAlert | undefined): boolean =>
  !!alert &&
  (alert.targetPriceUp != null ||
    alert.targetPriceDown != null ||
    alert.gainPct != null ||
    alert.lossPct != null)

/** 读取本地提醒配置 */
const loadWatchAlerts = (): WatchAlertMap => {
  try {
    const raw = localStorage.getItem(WATCH_ALERTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const toNumber = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? value : null
    const result: WatchAlertMap = {}
    for (const [code, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const record = value as Record<string, unknown>
      result[code] = {
        targetPriceUp: toNumber(record.targetPriceUp),
        targetPriceDown: toNumber(record.targetPriceDown),
        gainPct: toNumber(record.gainPct),
        lossPct: toNumber(record.lossPct),
      }
    }
    return result
  } catch {
    return {}
  }
}

/** 读取提醒触发记录（跨刷新保留，避免重复提醒） */
const loadAlertFiredState = (): AlertFiredState => {
  try {
    const raw = localStorage.getItem(WATCH_ALERT_STATE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object') {
        const record = parsed as { date?: unknown; fired?: unknown }
        if (
          typeof record.date === 'string' &&
          record.fired &&
          typeof record.fired === 'object' &&
          !Array.isArray(record.fired)
        ) {
          return {
            date: record.date,
            fired: record.fired as AlertFiredState['fired'],
          }
        }
      }
    }
  } catch {
    // 解析失败回退为空记录
  }
  return { date: '', fired: {} }
}

/** 净额（元）→ 亿元展示，缺失显示「—」 */
const formatYi = (v: number | null) =>
  v === null ? '—' : `${v > 0 ? '+' : ''}${(v / 1e8).toFixed(2)}亿`

/** 归一化买卖压力（0–1）→ 百分比展示，不代表真实资金金额。 */
const pressureView = (v: number | null) =>
  v === null ? '—' : `${(v * 100).toFixed(1)}%`

/** 资金流正负着色：流入红、流出绿 */
const netColor = (v: number | null) =>
  v === null ? 'inherit' : v > 0 ? '#ef4444' : v < 0 ? '#22c55e' : 'inherit'

/** 板块代码：东财「BK + 4 位数字」，统一在 90 市场（如 银行 BK0475）。 */
const SECTOR_CODE_RE = /^BK\d{4}$/i
/** 自选标的代码是否受支持：6 位股票/基金，或板块代码 BKxxxx。 */
const isTargetCode = (code: string) => /^\d{6}$/.test(code) || SECTOR_CODE_RE.test(code)
/**
 * 标的代码 → 东方财富 secid：
 * 板块 BKxxxx → 90.BKxxxx；沪市股票、5 开头 ETF 与沪 B 用 1.，其余用 0.
 */
const stockCodeToSecid = (code: string) =>
  SECTOR_CODE_RE.test(code)
    ? `90.${code.toUpperCase()}`
    : /^[569]/.test(code)
      ? `1.${code}`
      : `0.${code}`

const EASTMONEY_JSONP_TIMEOUT_MS = 5_000
let jsonpSeq = 0

/**
 * 东方财富 push2 接口按出口 IP 反爬：服务器（云主机 IP）会被拒，
 * 但浏览器（住宅/办公 IP）可正常访问。该接口支持 JSONP（cb 回调），
 * 因此服务端拿不到数据时改由前端直连，字段与东财口径完全一致。
 */
const jsonpJson = <T,>(url: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const callbackName = `__emJsonp${Date.now()}${jsonpSeq++}`
    const script = document.createElement('script')
    let timer = 0
    const cleanup = () => {
      window.clearTimeout(timer)
      script.remove()
      delete (window as unknown as Record<string, unknown>)[callbackName]
    }
    timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('东方财富直连超时'))
    }, EASTMONEY_JSONP_TIMEOUT_MS)
    ;(window as unknown as Record<string, unknown>)[callbackName] = (data: T) => {
      cleanup()
      resolve(data)
    }
    script.onerror = () => {
      cleanup()
      reject(new Error('东方财富直连失败'))
    }
    script.src = `${url}${url.includes('?') ? '&' : '?'}cb=${callbackName}`
    document.body.appendChild(script)
  })

type EastmoneyDiffRow = {
  f12?: string
  f14?: string
  f2?: number
  f3?: number
  f62?: number
  f184?: number
  f66?: number
  f72?: number
  f78?: number
  f84?: number
}

const toNullableNumber = (value: unknown): number | null => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * 浏览器直连东方财富拉取个股/ETF 资金流，字段与服务端完全一致。
 * 仅在服务端接口返回空数据时作为兜底调用。
 */
const fetchStockFlowDirect = async (
  codes: string[],
): Promise<StockCapitalFlowPayload | null> => {
  const uniq = [...new Set(codes.filter((code) => isTargetCode(code)))]
  if (uniq.length === 0) return null
  const secids = uniq.map(stockCodeToSecid).join(',')
  const json = await jsonpJson<{ data?: { diff?: EastmoneyDiffRow[] } }>(
    'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2' +
      `&secids=${secids}` +
      '&fields=f12,f14,f2,f3,f62,f184,f66,f72,f78,f84',
  )
  const diff = json?.data?.diff ?? []
  if (diff.length === 0) return null
  const map = new Map(diff.map((row) => [row.f12, row]))
  const stocks: StockCapitalFlowItem[] = uniq.map((code) => {
    const row = map.get(code)
    if (!row) {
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
      name: row.f14 ?? null,
      price: toNullableNumber(row.f2),
      changePct: toNullableNumber(row.f3),
      mainNet: toNullableNumber(row.f62),
      mainPct: toNullableNumber(row.f184),
      superLargeNet: toNullableNumber(row.f66),
      largeNet: toNullableNumber(row.f72),
      mediumNet: toNullableNumber(row.f78),
      smallNet: toNullableNumber(row.f84),
    }
  })
  return { stocks }
}

/** 服务端返回是否含有有效资金流数据，用于决定是否走前端直连兜底。 */
const hasStockFlowData = (payload: StockCapitalFlowPayload | null): boolean =>
  Boolean(payload?.stocks?.some((item) => item.mainNet !== null || item.price !== null))

/** 资金方向估算的滑动窗口（分钟）与判定阈值，需与服务端 capital-flow.mjs 保持一致。 */
const DIRECTION_WINDOW = 15
const DIRECTION_THRESHOLD = 0.05

type MinuteBar = { c: number; h: number; l: number; a: number }

/** CLV：收盘价在当根 K 线高低区间中的位置，[-1,1]。 */
const clvOf = (bar: MinuteBar): number => {
  const range = bar.h - bar.l
  return range > 0 ? (bar.c - bar.l - (bar.h - bar.c)) / range : 0
}

/** 窗口内按成交额归一的 CLV 压力分解，norm = 流入压力 − 流出压力。 */
const windowPressure = (bars: MinuteBar[]) => {
  let inflow = 0
  let outflow = 0
  let den = 0
  for (const bar of bars) {
    const clv = clvOf(bar)
    inflow += Math.max(clv, 0) * bar.a
    outflow += Math.max(-clv, 0) * bar.a
    den += bar.a
  }
  return den > 0
    ? {
        norm: (inflow - outflow) / den,
        inflowStrength: inflow / den,
        outflowStrength: outflow / den,
        amount: den,
      }
    : { norm: null, inflowStrength: null, outflowStrength: null, amount: 0 }
}

const classifyDirection = (norm: number | null): CapitalDirectionKind =>
  norm === null
    ? 'unknown'
    : norm > DIRECTION_THRESHOLD
      ? 'inflow'
      : norm < -DIRECTION_THRESHOLD
        ? 'outflow'
        : 'flat'

const emptyDirectionItem = (code: string, bars = 0): CapitalDirectionItem => ({
  code,
  direction: 'unknown',
  norm: null,
  inflowStrength: null,
  outflowStrength: null,
  recentNorm: null,
  recentInflowStrength: null,
  recentOutflowStrength: null,
  amount: null,
  bars,
})

/** 浏览器直连东方财富拉取 1 分钟分时，解析为 { c, h, l, a } 序列。 */
const fetchMinuteBarsDirect = async (code: string): Promise<MinuteBar[]> => {
  const json = await jsonpJson<{ data?: { trends?: string[] } }>(
    'https://push2his.eastmoney.com/api/qt/stock/trends2/get' +
      `?secid=${stockCodeToSecid(code)}` +
      '&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
      '&iscr=0&ndays=2',
  )
  const trends = json?.data?.trends ?? []
  // ndays=2 时返回最近两个交易日，按日期分组后取最近一个分时足量的交易日：
  // 开盘前/盘初当日分时不足时自动回退到上一交易日，避免整表为空。
  const groups = new Map<string, MinuteBar[]>()
  for (const line of trends) {
    const parts = line.split(',')
    const c = Number(parts[2])
    const h = Number(parts[3])
    const l = Number(parts[4])
    const a = Number(parts[6])
    if (![c, h, l, a].every(Number.isFinite)) continue
    const day = parts[0].slice(0, 10)
    const bucket = groups.get(day)
    if (bucket) bucket.push({ c, h, l, a })
    else groups.set(day, [{ c, h, l, a }])
  }
  const days = [...groups.keys()].sort()
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const bars = groups.get(days[i]) ?? []
    if (bars.length >= 10) return bars
  }
  return days.length ? (groups.get(days[days.length - 1]) ?? []) : []
}

/**
 * 浏览器直连东方财富估算资金方向，口径与服务端完全一致。
 * 仅在服务端接口返回空数据时作为兜底调用。
 */
const fetchCapitalDirectionDirect = async (
  codes: string[],
): Promise<CapitalDirectionPayload | null> => {
  const uniq = [...new Set(codes.filter((code) => isTargetCode(code)))].slice(0, 50)
  if (uniq.length === 0) return null
  const items = await Promise.all(
    uniq.map(async (code) => {
      let bars: MinuteBar[] = []
      try {
        bars = await fetchMinuteBarsDirect(code)
      } catch {
        bars = []
      }
      if (bars.length < 10) return emptyDirectionItem(code, bars.length)
      const { norm, inflowStrength, outflowStrength, amount } = windowPressure(bars)
      const {
        norm: recentNorm,
        inflowStrength: recentInflowStrength,
        outflowStrength: recentOutflowStrength,
      } = windowPressure(bars.slice(-DIRECTION_WINDOW))
      return {
        code,
        direction: classifyDirection(norm),
        norm,
        inflowStrength,
        outflowStrength,
        recentNorm,
        recentInflowStrength,
        recentOutflowStrength,
        amount,
        bars: bars.length,
      }
    }),
  )
  return { items }
}

/** 服务端返回是否含有有效方向估算数据，用于决定是否走前端直连兜底。 */
const hasCapitalDirectionData = (payload: CapitalDirectionPayload | null): boolean =>
  Boolean(payload?.items?.some((item) => item.norm !== null))

type IndexCache = {
  date: string
  snapshot: IndexSnapshot
}

const loadIndexCache = (): IndexCache | null => {
  try {
    const raw = localStorage.getItem(INDEX_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as IndexCache
    if (parsed.date !== todayText() || !parsed.snapshot) return null
    return parsed
  } catch {
    return null
  }
}

const saveIndexCache = (cache: IndexCache) => {
  try {
    localStorage.setItem(INDEX_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // 缓存失败不影响主流程
  }
}

/** 读取每日市场温度记录（按日期倒序，最多保留 240 个交易日） */
const loadMarketTemperature = (): MarketTemperatureRecord[] => {
  try {
    const raw = localStorage.getItem(MARKET_TEMPERATURE_CACHE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as MarketTemperatureRecord[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * 按日期写入/覆盖当日温度记录并倒序保存。
 * 内容与已有当日记录完全一致时返回原数组，避免无谓的重渲染。
 * 同时异步写入服务端公共 market_temperature 表（所有用户共享一份）。
 */
const upsertMarketTemperature = (
  records: MarketTemperatureRecord[],
  record: MarketTemperatureRecord,
): MarketTemperatureRecord[] => {
  const existing = records.find((item) => item.date === record.date)
  if (existing && JSON.stringify(existing) === JSON.stringify(record)) {
    return records
  }
  const next = [record, ...records.filter((item) => item.date !== record.date)]
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 240)
  try {
    localStorage.setItem(MARKET_TEMPERATURE_CACHE_KEY, JSON.stringify(next))
  } catch {
    // 缓存失败不影响主流程
  }
  // 异步同步到服务端公共表；失败不影响本地
  apiSend<{ updated: boolean }>('/api/market-temperature', 'POST', { record }).catch(() => {})
  return next
}
const currency = (value: number | null, digits = 0) =>
  value === null ? '—' : value.toFixed(digits)
const signedCapitalAmount = (event: Pick<CapitalEvent, 'type' | 'amount'>) =>
  event.type === '入金' || event.type === '分红' ? event.amount : -event.amount
const weightedAverage = (
  items: Array<{ weight: number; value: number | null }>,
) => {
  const valid = items.filter((item) => item.weight > 0 && item.value !== null)
  const totalWeight = valid.reduce((sum, item) => sum + item.weight, 0)
  if (totalWeight <= 0) return null
  return valid.reduce((sum, item) => sum + item.weight * (item.value ?? 0), 0) / totalWeight
}

function App() {
  const { user } = useSession()
  const [stocks, setStocks] = useState<StockRecord[]>(demoStocks)
  const [config, setConfig] = useState<StrategyConfig>(defaultConfig)
  const [market, setMarket] = useState(defaultMarketSnapshot)
  const [message, setMessage] = useState('正在读取服务端共享行情数据…')
  const [warning, setWarning] = useState('')
  const [dataMeta, setDataMeta] = useState<DataSourceMeta | null>(null)
  const [marketJob, setMarketJob] = useState<DailyMarketPayload | null>(null)
  const [indexSnapshot, setIndexSnapshot] = useState<IndexSnapshot | null>(null)
  const [indexUpdatedAt, setIndexUpdatedAt] = useState<Date | null>(null)
  const [marketTemperature, setMarketTemperature] = useState<
    MarketTemperatureRecord[]
  >(() => loadMarketTemperature())

  // 挂载时从服务端公共表拉取市场温度，覆盖本地缓存
  useEffect(() => {
    let active = true
    apiGet<{ records: MarketTemperatureRecord[] }>('/api/market-temperature').then((result) => {
      if (active && result.ok && result.data.records?.length) {
        setMarketTemperature(result.data.records)
        try {
          localStorage.setItem(MARKET_TEMPERATURE_CACHE_KEY, JSON.stringify(result.data.records))
        } catch {
          // 缓存失败不影响主流程
        }
      }
    })
    return () => {
      active = false
    }
  }, [])
  const [indexLoading, setIndexLoading] = useState(false)
  const indexRefreshInFlightRef = useRef(false)
  const [capitalFlow, setCapitalFlow] = useState<CapitalFlowPayload | null>(null)
  const [capitalFlowUpdatedAt, setCapitalFlowUpdatedAt] = useState<Date | null>(null)
  // 个股资金流：按分组管理自选股，仅当前分组中的股票会被查询
  const [watchGroups, setWatchGroups] = useState<WatchGroup[]>(() => loadWatchGroups())
  const [watchGroupDeviceId] = useState(() => loadWatchGroupDeviceId())
  const [activeGroupId, setActiveGroupId] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [renamingGroupId, setRenamingGroupId] = useState('')
  const [renameGroupName, setRenameGroupName] = useState('')
  const [pendingDeleteGroupId, setPendingDeleteGroupId] = useState('')
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({})
  const [watchlistInput, setWatchlistInput] = useState('')
  const [stockSearchMatches, setStockSearchMatches] = useState<StockSearchCandidate[]>([])
  const [stockSearchLoading, setStockSearchLoading] = useState(false)
  const [stockNameOverrides, setStockNameOverrides] = useState<Record<string, string>>({})
  const [watchGroupCsvNotice, setWatchGroupCsvNotice] = useState<{
    kind: 'success' | 'error'
    text: string
  } | null>(null)
  const [stockFlow, setStockFlow] = useState<StockCapitalFlowPayload | null>(null)
  const [stockFlowUpdatedAt, setStockFlowUpdatedAt] = useState<Date | null>(null)
  // 资金方向估算（实验性代理指标）：与个股资金流同一分组、同一刷新节奏
  const [capitalDirection, setCapitalDirection] = useState<CapitalDirectionPayload | null>(null)
  const [capitalDirectionUpdatedAt, setCapitalDirectionUpdatedAt] = useState<Date | null>(null)
  // 价格/涨跌幅提醒：配置随账号云同步，触发记录仅存本地（每个条件当天只提醒一次）
  const [watchAlerts, setWatchAlerts] = useState<WatchAlertMap>(() => loadWatchAlerts())
  const [alertEditingCode, setAlertEditingCode] = useState('')
  const [alertDraft, setAlertDraft] = useState<AlertDraft>(() => emptyAlertDraft())
  const [alertError, setAlertError] = useState('')
  const [alertToasts, setAlertToasts] = useState<PriceAlertToast[]>([])
  // 后台推送（浏览器关闭后仍可提醒）：订阅状态与操作中的提示
  const [pushState, setPushState] = useState<PushState>('default')
  const [pushBusy, setPushBusy] = useState(false)
  const [pushMessage, setPushMessage] = useState('')
  const pushSubscribedRef = useRef(false)
  const alertFiredRef = useRef<AlertFiredState>(loadAlertFiredState())
  const activeGroup = watchGroups.find((g) => g.id === activeGroupId) ?? watchGroups[0] ?? null
  const namedGroupCount = watchGroups.filter((group) => group.id !== UNASSIGNED_GROUP_ID).length
  const unassignedGroup = watchGroups.find((group) => group.id === UNASSIGNED_GROUP_ID) ?? null
  const pendingDeleteGroup =
    watchGroups.find((group) => group.id === pendingDeleteGroupId) ?? null
  const activeGroupCodes = activeGroup?.codes ?? []
  const activeCodesKey = activeGroupCodes.join(',')
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState('')
  const [scoreScope, setScoreScope] = useState<ScoreScope>('all')
  const [excludeFinancial, setExcludeFinancial] = useState(false)
  const [onlyNearPbFloor, setOnlyNearPbFloor] = useState(false)
  const [tripleLowTier, setTripleLowTier] = useState<TripleLowTier>('off')
  const [scoreQuery, setScoreQuery] = useState('')
  const [queryingHighCode, setQueryingHighCode] = useState<string | null>(null)
  const lastAutoHighQueryRef = useRef<string | null>(null)
  const [scoreSortKey, setScoreSortKey] = useState<ScoreSortKey | null>(null)
  const [scoreSortDirection, setScoreSortDirection] = useState<SortDirection>('desc')
  const [activeView, setActiveView] = useState<WorkspaceView>('overview')
  const [sidebarVisible, setSidebarVisible] = useState(true)
  // 「实时行情」页面按账户开通：未开通的账户不展示入口，也无法停留在该页面
  const canViewRealtime = user?.realtimeEnabled === true
  const visibleNavItems = navItems.filter(
    (item) => item.key !== 'realtime' || canViewRealtime,
  )

  // 未开通实时行情的账户若停留在该页面，自动回到市场概况
  useEffect(() => {
    if (activeView === 'realtime' && !canViewRealtime) {
      setActiveView('overview')
    }
  }, [activeView, canViewRealtime])
  const [stockQuery, setStockQuery] = useState('000589')
  const [industryQuery, setIndustryQuery] = useState('')
  const [snapshots, setSnapshots] = useState<ArchiveSnapshot[]>([])
  const [holdingImports, setHoldingImports] = useState<HoldingImport[]>([])
  const [holdingCodeInput, setHoldingCodeInput] = useState('')
  const [holdingWeightInput, setHoldingWeightInput] = useState('')
  const [holdingCostInput, setHoldingCostInput] = useState('')
  const [holdingDateInput, setHoldingDateInput] = useState('')
  const [cashBalance, setCashBalance] = useState(0)
  const [cashBalanceInput, setCashBalanceInput] = useState('0')
  const [totalAssets, setTotalAssets] = useState<number | null>(null)
  const [totalAssetsInput, setTotalAssetsInput] = useState('')
  const [capitalEvents, setCapitalEvents] = useState<CapitalEvent[]>([])
  const [capitalDateInput, setCapitalDateInput] = useState(todayText())
  const [historicalPbFloors, setHistoricalPbFloors] = useState<Record<string, number> | null>(null)
  const [historicalStockPbFloors, setHistoricalStockPbFloors] = useState<Record<string, number> | null>(null)
  const [industryCycle, setIndustryCycle] = useState<IndustryCycleResponse | null>(null)
  const [industryCycleLoading, setIndustryCycleLoading] = useState(true)
  const [industryCycleError, setIndustryCycleError] = useState<string | null>(null)
  const [industryCycleFetchAttempt, setIndustryCycleFetchAttempt] = useState(0)
  const [marketValuation, setMarketValuation] = useState<MarketValuationResponse | null>(null)
  const [marketValuationLoading, setMarketValuationLoading] = useState(false)
  const [marketValuationError, setMarketValuationError] = useState<string | null>(null)
  const [marketValuationProgress, setMarketValuationProgress] = useState<{
    done: number
    total: number
  } | null>(null)
  const [marketValuationFetchAttempt, setMarketValuationFetchAttempt] = useState(0)
  /** 标记下一次拉取是否走「重试」（构建失败后由用户触发） */
  const marketValuationRetryRef = useRef(false)
  const [cycleQuery, setCycleQuery] = useState('')
  const [cycleSelectValue, setCycleSelectValue] = useState('')
  const [cycleOnlyCyclical, setCycleOnlyCyclical] = useState(true)
  const [cycleMinScore, setCycleMinScore] = useState(0)
  const [cycleMinScoreInput, setCycleMinScoreInput] = useState('0')
  const [cycleSortKey, setCycleSortKey] = useState<CycleSortKey>('score')
  const [cycleSortDirection, setCycleSortDirection] = useState<SortDirection>('desc')
  const [stockValuation, setStockValuation] =
    useState<StockValuationResponse | null>(null)
  const [stockValuationLoading, setStockValuationLoading] = useState(false)
  const [stockValuationError, setStockValuationError] = useState<string | null>(
    null,
  )
  const [selectedCycleIndustry, setSelectedCycleIndustry] = useState<string | null>(null)
  const [capitalTypeInput, setCapitalTypeInput] = useState<CapitalEventType>('入金')
  const [capitalAmountInput, setCapitalAmountInput] = useState('')
  const [capitalNoteInput, setCapitalNoteInput] = useState('')

  useEffect(() => {
    try {
      const raw = localStorage.getItem(ARCHIVE_STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw) as ArchiveSnapshot[]
      setSnapshots(Array.isArray(parsed) ? parsed : [])
    } catch {
      setSnapshots([])
    }
  }, [])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HOLDING_STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw) as HoldingImport[]
      setHoldingImports(Array.isArray(parsed) ? parsed : [])
    } catch {
      setHoldingImports([])
    }
  }, [])

  useEffect(() => {
    syncSave('holdings', holdingImports)
  }, [holdingImports])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(CASH_BALANCE_STORAGE_KEY)
      if (!raw) return
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) {
        setCashBalance(parsed)
        setCashBalanceInput(parsed.toFixed(2))
      }
    } catch {
      setCashBalance(0)
      setCashBalanceInput('0')
    }
  }, [])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(TOTAL_ASSETS_STORAGE_KEY)
      if (!raw) return
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0) {
        setTotalAssets(parsed)
        setTotalAssetsInput(parsed.toFixed(2))
      }
    } catch {
      setTotalAssets(null)
      setTotalAssetsInput('')
    }
  }, [])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(CAPITAL_EVENTS_STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw) as CapitalEvent[]
      setCapitalEvents(Array.isArray(parsed) ? parsed : [])
    } catch {
      setCapitalEvents([])
    }
  }, [])

  // 拉取服务端按「大数模拟器」口径计算的行业历史统计 PB 底
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const resp = await fetch('/api/pb-floor')
        if (!resp.ok) return
        const data = await resp.json()
        if (cancelled) return
        if (data && data.floors && typeof data.floors === 'object') {
          setHistoricalPbFloors(data.floors)
        }
        if (data && data.stockFloors && typeof data.stockFloors === 'object') {
          setHistoricalStockPbFloors(data.stockFloors)
        }
      } catch {
        // 服务端不可用时静默回退到截面最低 PB
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // 拉取服务端缓存的行业 PB 月度序列（数据源从 2018 年起可用）
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setIndustryCycleLoading(true)
      setIndustryCycleError(null)
      try {
        const resp = await fetch('/api/industry-cycle')
        if (!resp.ok) {
          throw new Error(`接口请求失败（HTTP ${resp.status}）`)
        }
        const contentType = resp.headers.get('content-type') ?? ''
        if (!contentType.includes('application/json')) {
          throw new Error('当前服务未提供行业周期数据接口，请重启应用服务后重试')
        }
        const data = (await resp.json()) as IndustryCycleResponse
        if (cancelled) return
        if (!data || !Array.isArray(data.dates) || !data.series) {
          throw new Error('行业周期接口返回的数据格式不正确')
        }
        setIndustryCycle(data)
      } catch (error) {
        if (!cancelled) {
          setIndustryCycleError(
            error instanceof Error
              ? error.message
              : '行业周期数据加载失败，请检查服务端状态后重试',
          )
        }
      } finally {
        if (!cancelled) setIndustryCycleLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [industryCycleFetchAttempt])

  // 拉取服务端缓存的全市场 PB 月度序列。首次无缓存时服务端会后台构建，
  // 这里轮询进度并展示提示，避免长时间白屏；有缓存时一次请求即返回。
  useEffect(() => {
    if (activeView !== 'valuation') return
    let cancelled = false
    let timer: number | undefined
    setMarketValuationLoading(true)
    setMarketValuationError(null)

    const load = async (retry: boolean) => {
      try {
        const data = await fetchMarketValuation(retry)
        if (cancelled) return
        if (data.status === 'ready') {
          setMarketValuation(data)
          setMarketValuationProgress(null)
          setMarketValuationLoading(false)
          return
        }
        if (data.status === 'building') {
          setMarketValuationProgress({
            done: data.progress?.done ?? 0,
            total: data.progress?.total ?? 0,
          })
          timer = window.setTimeout(() => void load(false), 2000)
          return
        }
        setMarketValuationError(data.progress?.error ?? '市场估值序列生成失败')
        setMarketValuationLoading(false)
      } catch (error) {
        if (!cancelled) {
          setMarketValuationError(
            error instanceof Error ? error.message : '市场估值序列加载失败，请稍后重试',
          )
          setMarketValuationLoading(false)
        }
      }
    }

    void load(marketValuationRetryRef.current)
    marketValuationRetryRef.current = false

    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [activeView, marketValuationFetchAttempt])

  useEffect(() => {
    syncSave('cash', cashBalance)
  }, [cashBalance])

  useEffect(() => {
    syncSave('totalAssets', totalAssets)
  }, [totalAssets])

  useEffect(() => {
    syncSave('capitalEvents', capitalEvents)
  }, [capitalEvents])

  const scoredStocks = useMemo(
    () =>
      scoreStocks(
        stocks,
        config,
        historicalPbFloors ?? undefined,
        historicalStockPbFloors ?? undefined,
      ),
    [stocks, config, historicalPbFloors, historicalStockPbFloors],
  )
  const eligibleStocks = useMemo(
    () => scoredStocks.filter((stock) => stock.eligible),
    [scoredStocks],
  )
  const portfolio = useMemo(
    () => recommendPortfolio(scoredStocks, config, market),
    [scoredStocks, config, market],
  )
  const holdingDetails = useMemo<HoldingDetail[]>(() => {
    return holdingImports
      .map((item) => {
        const scoredMatched = scoredStocks.find((stock) => stock.code === item.code)
        const stockMatched =
          scoredMatched ?? stocks.find((stock) => stock.code === item.code)

        return {
          code: item.code,
          name: stockMatched?.name ?? item.name ?? item.code,
          sector: stockMatched?.sector ?? '—',
          industry: stockMatched?.industry ?? '未匹配',
          score: scoredMatched?.totalScore ?? 0,
          winProbability: scoredMatched?.winProbability ?? null,
          targetWeight: item.weight ?? 0,
          weightKnown: item.weight !== null,
          price: stockMatched?.price ?? null,
          pb: stockMatched?.pb ?? null,
          pe: stockMatched?.pe ?? null,
          costPrice: item.costPrice,
          buyDate: item.buyDate ?? null,
          parentNetProfit: stockMatched?.parentNetProfit ?? null,
          operatingCashFlow: stockMatched?.operatingCashFlow ?? null,
          reason: item.source === 'manual' ? '手动添加' : 'CSV 导入',
          sourceLabel: item.source === 'manual' ? '手动添加' : '同花顺/CSV 导入',
        }
      })
      .sort((a, b) => (b.targetWeight || 0) - (a.targetWeight || 0) || b.score - a.score)
  }, [holdingImports, scoredStocks, stocks])
  const holdingWeightByCode = useMemo(
    () => new Map(holdingDetails.map((item) => [item.code, item.targetWeight])),
    [holdingDetails],
  )
  const knownHoldingWeight = useMemo(
    () =>
      holdingDetails.reduce(
        (sum, item) => sum + (item.weightKnown ? Math.max(0, item.targetWeight) : 0),
        0,
      ),
    [holdingDetails],
  )
  const derivedTotalAsset = useMemo(() => {
    if (knownHoldingWeight < 0) return null
    if (knownHoldingWeight >= 1) return null
    return cashBalance / (1 - knownHoldingWeight)
  }, [cashBalance, knownHoldingWeight])
  /** 手动填写的总资产优先；留空时回退到「按持仓占比推算」 */
  const effectiveTotalAsset = totalAssets ?? derivedTotalAsset
  const estimatedHoldingMarketValue = useMemo(() => {
    if (effectiveTotalAsset === null) return null
    if (totalAssets !== null) return Math.max(0, effectiveTotalAsset - cashBalance)
    return effectiveTotalAsset * knownHoldingWeight
  }, [effectiveTotalAsset, totalAssets, cashBalance, knownHoldingWeight])
  /** 手动填写总资产时按金额算仓位，否则沿用持仓占比合计 */
  const currentPositionRatio = useMemo(() => {
    if (totalAssets === null || totalAssets <= 0) return knownHoldingWeight
    return Math.min(1, Math.max(0, (estimatedHoldingMarketValue ?? 0) / totalAssets))
  }, [totalAssets, estimatedHoldingMarketValue, knownHoldingWeight])
  const capitalNetFlow = useMemo(
    () => capitalEvents.reduce((sum, item) => sum + signedCapitalAmount(item), 0),
    [capitalEvents],
  )
  /** 沪深双创（上证+深证+创业板）资金流总和：按日期/时间聚合三个指数的主力、超大单、小单净流入 */
  const hsccCapitalFlow = useMemo(() => {
    const indices = (capitalFlow?.indices ?? []).filter((idx) =>
      HSCC_INDEX_CODES.includes(idx.code),
    )
    const seriesMap = new Map<string, CapitalFlowSeriesPoint>()
    for (const idx of indices) {
      for (const p of idx.series ?? []) {
        const existing = seriesMap.get(p.date)
        if (existing) {
          existing.mainNet += p.mainNet
          existing.superLargeNet += p.superLargeNet
          existing.smallNet += p.smallNet
        } else {
          seriesMap.set(p.date, { ...p })
        }
      }
    }
    const series = [...seriesMap.values()].sort((a, b) => a.date.localeCompare(b.date))

    const intradayMap = new Map<string, IntradayFlowPoint>()
    for (const idx of indices) {
      for (const p of idx.intradaySeries ?? []) {
        const existing = intradayMap.get(p.time)
        if (existing) {
          existing.mainNet += p.mainNet
          existing.superLargeNet += p.superLargeNet
          existing.smallNet += p.smallNet
        } else {
          intradayMap.set(p.time, { ...p })
        }
      }
    }
    const intradaySeries = [...intradayMap.values()].sort((a, b) =>
      a.time.localeCompare(b.time),
    )
    return { series, intradaySeries }
  }, [capitalFlow])
  const holdingWeightedPb = useMemo(
    () =>
      weightedAverage(
        holdingDetails.map((item) => ({
          weight: item.weightKnown ? item.targetWeight : 0,
          value: item.pb,
        })),
      ),
    [holdingDetails],
  )
  const holdingWeightedPe = useMemo(
    () =>
      weightedAverage(
        holdingDetails.map((item) => ({
          weight: item.weightKnown ? item.targetWeight : 0,
          value: item.pe,
        })),
      ),
    [holdingDetails],
  )
  const estimatedFloatingProfit = useMemo(() => {
    if (estimatedHoldingMarketValue === null || estimatedHoldingMarketValue <= 0) {
      return null
    }
    if (knownHoldingWeight <= 0) return null
    const profit = holdingDetails.reduce((sum, item) => {
      if (!item.weightKnown || item.price === null || item.costPrice === null || item.price <= 0) {
        return sum
      }
      const share = item.targetWeight / knownHoldingWeight
      const currentValue = estimatedHoldingMarketValue * share
      const estimatedCostValue = currentValue * (item.costPrice / item.price)
      return sum + (currentValue - estimatedCostValue)
    }, 0)
    return Number.isFinite(profit) ? profit : null
  }, [estimatedHoldingMarketValue, knownHoldingWeight, holdingDetails])
  const marketSummary = useMemo(() => summarizeMarket(market), [market])
  const exposure = useMemo(() => portfolioExposure(portfolio), [portfolio])
  const indexBand = useMemo(
    () => pickIndexPositionBand(indexSnapshot?.price ?? null),
    [indexSnapshot],
  )
  // 档位相邻关系：bands 按点位从高到低排列，index+1 为更低点位（仓位更重）
  const indexBandIndex = indexBand ? INDEX_POSITION_BANDS.indexOf(indexBand) : -1
  const lowerIndexBand =
    indexBandIndex >= 0 ? INDEX_POSITION_BANDS[indexBandIndex + 1] ?? null : null
  const upperIndexBand =
    indexBandIndex > 0 ? INDEX_POSITION_BANDS[indexBandIndex - 1] : null

  /** 当日市场温度：把关键指标固化成一行，按日期累积留存 */
  const todayTemperature = useMemo<MarketTemperatureRecord>(
    () =>
      computeMarketTemperature(stocks, indexSnapshot?.price ?? null, config, {
        historicalPbFloors: historicalPbFloors ?? undefined,
        historicalStockPbFloors: historicalStockPbFloors ?? undefined,
      }),
    [stocks, indexSnapshot, config, historicalPbFloors, historicalStockPbFloors],
  )

  // 有全市场数据时，按日期写入/覆盖当日温度记录
  useEffect(() => {
    if (stocks.length === 0) return
    setMarketTemperature((prev) =>
      upsertMarketTemperature(prev, todayTemperature),
    )
  }, [stocks.length, todayTemperature])
  const industrySummaries = useMemo(
    () => summarizeIndustries(scoredStocks, historicalPbFloors ?? undefined),
    [scoredStocks, historicalPbFloors],
  )
  const portfolioSummaries = useMemo(
    () => summarizePortfolioIndustries(holdingDetails),
    [holdingDetails],
  )
  const recommendedPortfolioSummaries = useMemo(
    () => summarizePortfolioIndustries(portfolio),
    [portfolio],
  )
  const aiHighlights = useMemo(
    () => buildAiHighlights(scoredStocks, industrySummaries, portfolio),
    [scoredStocks, industrySummaries, portfolio],
  )
  const [pbLo, pbHi] = pbBand(config.discount)
  const [peLo, peHi] = peBand(config.discount)

  const pendingKline = useMemo(
    () =>
      scoredStocks.filter(
        (stock) => stock.lowPrice1y === null || stock.lowPrice3y === null,
      ).length,
    [scoredStocks],
  )
  const visibleStocks = useMemo(() => {
    const keyword = normalize(scoreQuery)
    return scoredStocks.filter(
      (stock) =>
        (!excludeFinancial || !isFinancialStock(stock)) &&
        (scoreScope === 'all' ||
          (scoreScope === 'eligible' && stock.eligible) ||
          (scoreScope === 'riskPassed' && riskPassed(stock))) &&
        (!onlyNearPbFloor ||
          (stock.pbVsFloorPct !== null &&
            stock.pbVsFloorPct <= PB_FLOOR_NEAR_PCT)) &&
        matchesTripleLow(stock, tripleLowTier) &&
        (!keyword ||
          stock.code.includes(keyword) ||
          normalize(stock.name).includes(keyword) ||
          normalize(stock.industry).includes(keyword) ||
          normalize(stock.sector).includes(keyword)),
    )
  }, [scoredStocks, scoreScope, excludeFinancial, onlyNearPbFloor, tripleLowTier, scoreQuery])

  /** 按当前列与方向排序；未选择列时保持原始顺序，空值始终排在最后 */
  const sortedVisibleStocks = useMemo(() => {
    if (scoreSortKey === null) return visibleStocks
    const direction = scoreSortDirection === 'asc' ? 1 : -1
    const valueOf = (stock: ScoredStock): number | string | null => {
      switch (scoreSortKey) {
        case 'name':
          return stock.name
        case 'industry':
          return `${stock.sector} ${stock.industry}`
        case 'holding':
          return holdingWeightByCode.get(stock.code) ?? null
        case 'score':
          return stock.totalScore
        case 'pb':
          return stock.pb
        case 'stockPbFloor':
          return stock.stockPbFloor
        case 'pe':
          return stock.pe
        case 'price':
          return stock.price
        case 'gain1y':
          return stock.gain1y
        case 'gain3y':
          return stock.gain3y
        case 'mine':
          return stock.mineScore
        case 'marketCap':
          return stock.marketCap
        case 'dividendYield':
          return stock.dividendYield
        case 'pledgeRatio':
          return stock.pledgeRatio
        case 'goodwillRatio':
          return stock.goodwillRatio
        case 'debtRatio':
          return stock.debtRatio
        case 'cashRatio': {
          // 经营现金流为负时排到最差，便于按现金质量排序
          const cash = cashFlowRisk(stock.operatingCashFlow, stock.parentNetProfit)
          return cash.negative ? -1 : cash.ratio
        }
        case 'eligible':
          return stock.eligible ? 1 : 0
        default:
          return null
      }
    }
    const isBlank = (value: number | string | null) =>
      value === null ||
      value === undefined ||
      value === '' ||
      (typeof value === 'number' && !Number.isFinite(value))

    return visibleStocks
      .map((stock, index) => ({ stock, index, value: valueOf(stock) }))
      .sort((a, b) => {
        const blankA = isBlank(a.value)
        const blankB = isBlank(b.value)
        if (blankA && blankB) return a.index - b.index
        if (blankA) return 1
        if (blankB) return -1
        if (typeof a.value === 'string' && typeof b.value === 'string') {
          return a.value.localeCompare(b.value, 'zh-Hans-CN') * direction
        }
        return ((a.value as number) - (b.value as number)) * direction
      })
      .map((item) => item.stock)
  }, [visibleStocks, scoreSortKey, scoreSortDirection, holdingWeightByCode])

  const toggleScoreSort = (key: ScoreSortKey) => {
    if (scoreSortKey === key) {
      setScoreSortDirection(scoreSortDirection === 'asc' ? 'desc' : 'asc')
      return
    }
    setScoreSortKey(key)
    setScoreSortDirection(TEXT_SORT_KEYS.includes(key) ? 'asc' : 'desc')
  }

  /**
   * 大数评分表各列说明，鼠标悬停表头时展示。
   * 口径全部来自公开数据源与策略代码，不含模拟器私有数据。
   */
  const COLUMN_TOOLTIPS: Partial<Record<ScoreSortKey, string>> = {
    name: '股票名称与 6 位代码。点击列头可按名称排序。',
    industry: '一级行业 / 细分行业，由东方财富 BOARD_NAME 归一化得到。',
    holding: '你的实际持仓占比(%)，来自手动添加或 CSV 导入，非系统生成。',
    score:
      '三好学生评分（满分 300）= PB 得分 + PE 得分 + 涨幅得分。> 200 分视为入池门槛。',
    pb:
      '市净率。颜色按距行业 PB 底的偏离着色：绿=贴近底部，黄=已离开，红=明显偏离。悬停可看具体偏离值。',
    stockPbFloor:
      '个股 PB 底：历史月度采样最低正 PB 与当前 PB 取较低值，避免月内新低未被月度采样捕捉。',
    pe: '市盈率(TTM)。亏损或负值记为无效，不参与估值评分。',
    price: '当前现价。优先使用腾讯快照实时价，缺省时回退东方财富交易日快照。',
    gain1y:
      '一年内涨幅 = (现价 − 一年内最低价) ÷ 一年内最低价。一年内最低价由腾讯 52 周快照提供。',
    gain3y:
      '三年内涨幅 = (现价 − 三年内最低价) ÷ 三年内最低价。三年内最低价由腾讯前复权日线逐只补齐。',
    mine:
      `扫雷宝评分（满分 100）。按商誉占净资产、股权质押比例与经营现金流质量连续扣分；商誉或质押 ≥ 20% 触发硬过滤并剔除，经营现金流问题只扣分不剔除。`,
    marketCap: '总市值（亿元），来自东方财富。',
    dividendYield:
      '股息率(%) = 近 12 个月已实施税前每 10 股派息 ÷ 10 ÷ 现价 × 100。未实施方案与未来日期不计入。',
    pledgeRatio: '股权质押比例(%)，最新交易日数据，来自东方财富 RPT_CSDC_LIST_NEWEST。',
    goodwillRatio: '商誉占净资产比例(%)，最新报告期，来自东方财富 RPT_GOODWILL_STOCKDETAILS。',
    debtRatio:
      '资产负债率(%)，右侧小字为该值相对同行业中位数的偏离（百分点）。宽容上限 = 行业资产负债率中位数 × (1 + 宽容幅度，默认 15%)，超过上限不予入池。',
    cashRatio:
      `现金含量 = 经营活动现金流净额 / 归母净利润，最新报告期，来自东方财富经营现金流与业绩报表。低于 ${MIN_CASH_TO_PROFIT_RATIO} 按差额扣扫雷宝分数；经营现金流为负标「为负」，此时不计算比值。数据缺失按不扣分处理。`,
    eligible: '入池状态：通过 = 满足全部筛选条件；未通过 = 至少一项不满足。',
  }

  const renderScoreSortHeader = (key: ScoreSortKey, label: string) => {
    const isActive = scoreSortKey === key
    const tooltip = COLUMN_TOOLTIPS[key]
    return (
      <th
        key={key}
        aria-sort={
          isActive ? (scoreSortDirection === 'asc' ? 'ascending' : 'descending') : 'none'
        }
      >
        <button
          type="button"
          className={isActive ? 'sort-button active' : 'sort-button'}
          onClick={() => toggleScoreSort(key)}
        >
          <span>{label}</span>
          <span className="sort-arrows" aria-hidden="true">
            <span className={isActive && scoreSortDirection === 'asc' ? 'arrow on' : 'arrow'}>
              ▲
            </span>
            <span className={isActive && scoreSortDirection === 'desc' ? 'arrow on' : 'arrow'}>
              ▼
            </span>
          </span>
          {tooltip && <span className="sort-tooltip" role="tooltip">{tooltip}</span>}
        </button>
      </th>
    )
  }

  const searchedStocks = useMemo(() => {
    const keyword = normalize(stockQuery)
    if (!keyword) return []
    return scoredStocks
      .filter((stock) => {
        const hay = `${stock.code} ${stock.name} ${stock.industry}`.toLowerCase()
        return hay.includes(keyword)
      })
      .slice(0, 12)
  }, [scoredStocks, stockQuery])
  const selectedStock = searchedStocks[0] ?? null

  // 选中个股变化时拉取该股 PE/PB 历史走势（服务端按 2018 至今季度采样）
  const selectedStockCode = selectedStock?.code ?? null
  useEffect(() => {
    if (selectedStockCode === null) {
      setStockValuation(null)
      setStockValuationError(null)
      return
    }
    let cancelled = false
    ;(async () => {
      setStockValuationLoading(true)
      setStockValuationError(null)
      try {
        const resp = await fetch(
          `/api/stock-valuation?code=${encodeURIComponent(selectedStockCode)}`,
        )
        const contentType = resp.headers.get('content-type') ?? ''
        if (!contentType.includes('application/json')) {
          throw new Error('当前服务未提供个股估值历史接口，请重启应用服务后重试')
        }
        const data = (await resp.json()) as StockValuationResponse
        if (cancelled) return
        if (data.error) {
          setStockValuation(null)
          setStockValuationError(data.error)
          return
        }
        setStockValuation(data)
      } catch (error) {
        if (!cancelled) {
          setStockValuation(null)
          setStockValuationError(
            error instanceof Error ? error.message : '个股估值历史加载失败',
          )
        }
      } finally {
        if (!cancelled) setStockValuationLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [selectedStockCode])

  const visibleIndustries = useMemo(() => {
    const keyword = normalize(industryQuery)
    if (!keyword) return industrySummaries
    return industrySummaries.filter((item) => {
      const hay = `${item.industry} ${item.bestStockName ?? ''} ${item.bestStockCode ?? ''}`.toLowerCase()
      return hay.includes(keyword)
    })
  }, [industryQuery, industrySummaries])

  /**
   * 周期行业页面数据：把服务端的月度 PB 序列换算成周期特征与周期性评分，
   * 再按搜索词、是否周期行业、最低评分做筛选。
   */
  const cycleIndustryOptions = useMemo<CycleRow[]>(() => {
    if (!industryCycle) return []
    return Object.entries(industryCycle.series)
      .map<CycleRow>(([industry, series]) => {
        const stats = computeCycleStats(series, industryCycle.dates)
        const group = classifyCyclical(industry)
        return { industry, group, stats, score: scoreCyclicality(group, stats) }
      })
      .filter((row) => row.stats.current !== null)
      .filter((row) => (cycleOnlyCyclical ? row.group !== null : true))
      .filter((row) => row.score.total >= cycleMinScore)
      .sort((a, b) => a.industry.localeCompare(b.industry))
  }, [industryCycle, cycleOnlyCyclical, cycleMinScore])

  const cycleRows = useMemo<CycleRow[]>(() => {
    const keyword = normalize(cycleQuery)
    const valueOf = (row: CycleRow): number | null => {
      switch (cycleSortKey) {
        case 'current':
          return row.stats.current
        case 'floor':
          return row.stats.min
        case 'percentile':
          return row.stats.percentile
        case 'amplitude':
          return row.stats.amplitude
        case 'trend1y':
          return row.stats.trend1y
        default:
          return row.score.total
      }
    }

    return cycleIndustryOptions
      .filter((row) => (keyword ? row.industry.toLowerCase().includes(keyword) : true))
      .sort((a, b) => {
        const left = valueOf(a)
        const right = valueOf(b)
        if (left === null && right === null) return a.industry.localeCompare(b.industry)
        if (left === null) return 1
        if (right === null) return -1
        const diff = cycleSortDirection === 'desc' ? right - left : left - right
        return diff !== 0 ? diff : a.industry.localeCompare(b.industry)
      })
  }, [
    cycleIndustryOptions,
    cycleQuery,
    cycleSortKey,
    cycleSortDirection,
  ])

  const selectedCycleRow =
    cycleRows.find((row) => row.industry === selectedCycleIndustry) ??
    cycleRows[0] ??
    null

  const handleCycleSort = (key: CycleSortKey) => {
    if (cycleSortKey === key) {
      setCycleSortDirection((current) => (current === 'desc' ? 'asc' : 'desc'))
      return
    }
    setCycleSortKey(key)
    setCycleSortDirection(key === 'percentile' ? 'asc' : 'desc')
  }

  const renderCycleSortHeader = (key: CycleSortKey, label: string) => {
    const isActive = cycleSortKey === key
    return (
      <th
        key={key}
        aria-sort={
          isActive ? (cycleSortDirection === 'asc' ? 'ascending' : 'descending') : 'none'
        }
      >
        <button
          type="button"
          className={isActive ? 'sort-button active' : 'sort-button'}
          onClick={() => handleCycleSort(key)}
        >
          <span>{label}</span>
          <span className="sort-arrows" aria-hidden="true">
            <span className={isActive && cycleSortDirection === 'asc' ? 'arrow on' : 'arrow'}>
              ▲
            </span>
            <span className={isActive && cycleSortDirection === 'desc' ? 'arrow on' : 'arrow'}>
              ▼
            </span>
          </span>
        </button>
      </th>
    )
  }

  const persistSnapshots = (next: ArchiveSnapshot[]) => {
    setSnapshots(next)
    syncSave('archives', next)
  }

  const handleConfigChange = (key: keyof StrategyConfig, value: number) => {
    setConfig((current) => ({ ...current, [key]: value }))
  }

  // 拉取上证指数快照：轻量接口只请求报价，不拉历史 K 线。
  const refreshIndexSnapshot = async (): Promise<boolean> => {
    if (indexRefreshInFlightRef.current) return false
    indexRefreshInFlightRef.current = true
    setIndexLoading(true)
    try {
      const entry = await fetchIndexSnapshot()
      if (!entry || entry.lastClose === null) return false
      const snapshot: IndexSnapshot = {
        price: entry.lastClose,
        high1y: entry.high1y,
        low1y: entry.low1y,
      }
      setIndexSnapshot(snapshot)
      setIndexUpdatedAt(new Date())
      saveIndexCache({ date: todayText(), snapshot })
      return true
    } finally {
      indexRefreshInFlightRef.current = false
      setIndexLoading(false)
    }
  }

  // 行情由单个服务端任务统一拉取，所有访客只读取共享快照。
  useEffect(() => {
    let cancelled = false
    let requestInFlight = false
    let loadedRunDate: string | null = null
    let loadedFinalVersion: string | null = null
    let lastNoticeKey: string | null = null

    const refreshServerMarket = async () => {
      if (requestInFlight) return
      requestInFlight = true
      try {
        const response = await fetch('/api/market-data?status=1')
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const payload = (await response.json()) as DailyMarketPayload
        if (cancelled) return

        setMarketJob(payload)
        const isFinal = [
          'complete',
          'complete_with_errors',
          'no_new_trading_day',
        ].includes(payload.status)
        const finalVersion = `${payload.runDate}:${payload.status}:${payload.updatedAt}`
        const shouldLoadSnapshot =
          Boolean(payload.meta && payload.runDate) &&
          (loadedRunDate !== payload.runDate ||
            (isFinal && loadedFinalVersion !== finalVersion))

        if (shouldLoadSnapshot) {
          const snapshotResponse = await fetch('/api/market-data')
          if (!snapshotResponse.ok) {
            throw new Error(`行情快照接口返回 HTTP ${snapshotResponse.status}`)
          }
          const snapshot = (await snapshotResponse.json()) as DailyMarketPayload
          if (cancelled) return
          if (snapshot.stocks.length > 0 && snapshot.meta) {
            setStocks(snapshot.stocks)
            setMarket(deriveMarketSnapshot(snapshot.stocks))
            setDataMeta(snapshot.meta)
            loadedRunDate = snapshot.runDate
            setMessage(
              `服务端共享行情：${snapshot.meta.total} 只 A 股，交易日 ${snapshot.meta.tradeDate}；` +
                `已补齐 ${snapshot.meta.klineCount} 只 K 线。`,
            )
          }
        }
        if (isFinal) {
          loadedFinalVersion = finalVersion
        }

        const noticeKey = `${payload.runDate}:${payload.status}:${payload.phase}`
        if (!payload.meta && noticeKey !== lastNoticeKey) {
          lastNoticeKey = noticeKey
          setMessage(
            payload.status === 'fetching_market'
              ? '服务端正在拉取全市场数据，完成后此处会自动更新。'
              : '服务端行情任务将在每个交易日 15:00（北京时间）自动运行。',
          )
        }
      } catch (error) {
        if (!cancelled) {
          setWarning(
            `读取服务端共享行情失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } finally {
        requestInFlight = false
      }
    }

    void refreshServerMarket()
    const timer = window.setInterval(refreshServerMarket, 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  // 挂载时先显示当天缓存，再每分钟自动更新；标签页隐藏时暂停请求。
  const indexFetchRef = useRef<() => Promise<boolean>>(async () => false)
  indexFetchRef.current = refreshIndexSnapshot
  useEffect(() => {
    const cached = loadIndexCache()
    if (cached) setIndexSnapshot(cached.snapshot)

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        void indexFetchRef.current()
      }
    }
    refreshWhenVisible()
    const timer = window.setInterval(
      refreshWhenVisible,
      INDEX_REFRESH_INTERVAL_MS,
    )
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [])

  // 资金流向：仅「实时行情」页面消费，进入该页面后每 30 秒刷新一次，标签页隐藏时暂停。
  useEffect(() => {
    if (activeView !== 'realtime') return
    let inFlight = false
    const refresh = async () => {
      if (document.visibilityState !== 'visible' || inFlight) return
      inFlight = true
      try {
        const response = await fetch('/api/capital-flow')
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const payload = (await response.json()) as CapitalFlowPayload
        setCapitalFlow(payload)
        setCapitalFlowUpdatedAt(new Date())
      } catch {
        // 静默失败，不阻塞页面
      } finally {
        inFlight = false
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, CAPITAL_FLOW_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [activeView])

  // 自选分组持久化：写本地 + 异步同步云端（多设备共享）
  useEffect(() => {
    syncSave('watchGroups', watchGroups)
  }, [watchGroups])

  // 提醒配置持久化：写本地 + 异步同步云端（多设备共享）
  useEffect(() => {
    syncSave('watchAlerts', watchAlerts)
  }, [watchAlerts])

  // 后台推送：页面加载时静默重同步订阅（浏览器可能轮换 endpoint），并刷新订阅状态
  useEffect(() => {
    if (!isPushSupported()) {
      setPushState('unsupported')
      return
    }
    let cancelled = false
    void (async () => {
      await resyncPushSubscription()
      const state = await getPushState()
      if (cancelled) return
      pushSubscribedRef.current = state === 'subscribed'
      setPushState(state)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!user?.realtimeEnabled) return
    const codes = [...new Set(watchGroups.flatMap((group) => group.codes))]
    let cancelled = false
    let retryTimer = 0
    const syncWatchlist = async (attempt = 0) => {
      const result = await apiSend('/api/realtime-watchlist', 'PUT', {
        deviceId: watchGroupDeviceId,
        codes,
      })
      if (!cancelled && !result.ok && attempt < 3) {
        retryTimer = window.setTimeout(
          () => void syncWatchlist(attempt + 1),
          1_000 * 2 ** attempt,
        )
      }
    }
    void syncWatchlist()
    return () => {
      cancelled = true
      window.clearTimeout(retryTimer)
    }
  }, [watchGroups, watchGroupDeviceId, user?.id, user?.realtimeEnabled])

  // 保证当前分组始终有效（首次进入或删除分组后回退到第一个分组）
  useEffect(() => {
    if (!watchGroups.some((g) => g.id === activeGroupId)) {
      setActiveGroupId(watchGroups[0]?.id ?? '')
    }
  }, [watchGroups, activeGroupId])

  // 个股资金流 + 资金方向估算：同一分组、同一次刷新，保证两个面板时间同步；
  // 每 30 秒刷新一次，标签页隐藏时暂停。服务端无数据时改由前端直连东财兜底。
  useEffect(() => {
    if (activeView !== 'realtime' || !activeCodesKey) return
    let cancelled = false
    let inFlight = false
    const refresh = async () => {
      if (cancelled || document.visibilityState !== 'visible' || inFlight) return
      inFlight = true
      const codes = activeCodesKey.split(',')
      const timestamp = new Date()
      try {
        const [stockPayload, directionPayload] = await Promise.all([
          (async () => {
            try {
              const response = await fetch(`/api/stock-capital-flow?codes=${activeCodesKey}`)
              if (response.ok) {
                const serverPayload = (await response.json()) as StockCapitalFlowPayload
                if (hasStockFlowData(serverPayload)) return serverPayload
              }
            } catch {
              // 服务端不可用时继续尝试前端直连兜底
            }
            return fetchStockFlowDirect(codes)
          })(),
          (async () => {
            try {
              const response = await fetch(`/api/capital-direction?codes=${activeCodesKey}`)
              if (response.ok) {
                const serverPayload = (await response.json()) as CapitalDirectionPayload
                if (hasCapitalDirectionData(serverPayload)) return serverPayload
              }
            } catch {
              // 服务端不可用时继续尝试前端直连兜底
            }
            return fetchCapitalDirectionDirect(codes)
          })(),
        ])
        if (cancelled) return
        if (stockPayload) {
          setStockFlow(stockPayload)
          setStockFlowUpdatedAt(timestamp)
        }
        if (directionPayload) {
          setCapitalDirection(directionPayload)
          setCapitalDirectionUpdatedAt(timestamp)
        }
      } catch {
        // 静默失败，不阻塞页面
      } finally {
        inFlight = false
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, STOCK_FLOW_REFRESH_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeView, activeCodesKey])

  // 价格/涨跌幅提醒：随个股资金流刷新评估，命中的条件当天只提醒一次；
  // 同时展示页内浮层卡片，并在已授权时发送浏览器系统通知。
  useEffect(() => {
    if (!stockFlow) return
    const dateKey = localDateKey()
    const state = alertFiredRef.current
    if (state.date !== dateKey) {
      state.date = dateKey
      state.fired = {}
    }
    const newToasts: PriceAlertToast[] = []
    for (const item of stockFlow.stocks) {
      const alert = watchAlerts[item.code]
      if (!hasAnyAlert(alert)) continue
      const fired = state.fired[item.code] ?? (state.fired[item.code] = {})
      const name = item.name ?? stockNameOverrides[item.code] ?? item.code
      const tryFire = (key: AlertFieldKey, hit: boolean, title: string, body: string) => {
        if (!hit || fired[key]) return
        fired[key] = true
        newToasts.push({
          id: `${item.code}-${key}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title,
          body,
        })
      }
      const price = item.price
      const changePct = item.changePct
      if (price != null && alert.targetPriceUp != null) {
        tryFire(
          'targetPriceUp',
          price >= alert.targetPriceUp,
          `${name} 到达目标价`,
          `最新价 ${price.toFixed(4)}，已涨到目标价 ${alert.targetPriceUp}。`,
        )
      }
      if (price != null && alert.targetPriceDown != null) {
        tryFire(
          'targetPriceDown',
          price <= alert.targetPriceDown,
          `${name} 跌破目标价`,
          `最新价 ${price.toFixed(4)}，已跌到目标价 ${alert.targetPriceDown}。`,
        )
      }
      if (changePct != null && alert.gainPct != null) {
        tryFire(
          'gainPct',
          changePct >= alert.gainPct,
          `${name} 当日涨幅达标`,
          `当日涨幅 ${changePct > 0 ? '+' : ''}${changePct.toFixed(2)}%，达到设定 +${alert.gainPct}%。`,
        )
      }
      if (changePct != null && alert.lossPct != null) {
        tryFire(
          'lossPct',
          changePct <= -alert.lossPct,
          `${name} 当日跌幅达标`,
          `当日跌幅 ${changePct.toFixed(2)}%，达到设定 -${alert.lossPct}%。`,
        )
      }
    }
    if (newToasts.length === 0) return
    try {
      localStorage.setItem(WATCH_ALERT_STATE_KEY, JSON.stringify(state))
    } catch {
      // 触发记录写入失败不影响提醒展示
    }
    setAlertToasts((prev) => [...newToasts, ...prev].slice(0, 8))
    for (const toast of newToasts) {
      try {
        // 已开启后台推送时，系统通知由 Service Worker 统一弹出，避免重复提醒
        if (
          !pushSubscribedRef.current &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          new Notification(toast.title, { body: toast.body })
        }
      } catch {
        // 系统通知失败静默，页内浮层仍会展示
      }
      window.setTimeout(() => {
        setAlertToasts((prev) => prev.filter((t) => t.id !== toast.id))
      }, 15_000)
    }
  }, [stockFlow, watchAlerts, stockNameOverrides])

  const addWatchStockCode = (code: string, name?: string) => {
    if (!activeGroup) return
    if (name) {
      setStockNameOverrides((prev) => ({ ...prev, [code]: name }))
    }
    if (activeGroup.codes.includes(code)) {
      setWatchlistInput('')
      setStockSearchMatches([])
      return
    }
    if (
      activeGroup.id !== UNASSIGNED_GROUP_ID &&
      activeGroup.codes.length >= MAX_GROUP_STOCKS
    ) {
      setWarning(`每个普通标签最多 ${MAX_GROUP_STOCKS} 个标的，请新建标签或移除部分标的。`)
      return
    }
    setWatchGroups((prev) =>
      prev.map((g) => (g.id === activeGroup.id ? { ...g, codes: [...g.codes, code] } : g)),
    )
    setWatchlistInput('')
    setStockSearchMatches([])
  }

  const handleAddWatchStock = async () => {
    const query = watchlistInput.trim()
    if (!query) {
      setWarning('请输入 6 位股票/ETF 代码、板块代码或股票名称。')
      return
    }
    if (isTargetCode(query)) {
      addWatchStockCode(SECTOR_CODE_RE.test(query) ? query.toUpperCase() : query)
      return
    }

    setStockSearchLoading(true)
    setStockSearchMatches([])
    try {
      const response = await fetch(`/api/stock-search?q=${encodeURIComponent(query)}`)
      const payload = (await response.json()) as {
        stocks?: StockSearchCandidate[]
        error?: string
      }
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`)
      const matches = payload.stocks ?? []
      if (matches.length === 0) {
        setWarning(`没有找到「${query}」对应的 A 股、场内基金或板块，请检查名称或代码。`)
      } else if (matches.length === 1) {
        addWatchStockCode(matches[0].code, matches[0].name)
      } else {
        setStockSearchMatches(matches)
      }
    } catch (error) {
      setWarning(
        error instanceof Error ? error.message : '股票搜索失败，请稍后重试。',
      )
    } finally {
      setStockSearchLoading(false)
    }
  }

  const handleRemoveWatchStock = (code: string) => {
    if (!activeGroup) return
    setWatchGroups((prev) =>
      prev.map((g) =>
        g.id === activeGroup.id ? { ...g, codes: g.codes.filter((c) => c !== code) } : g,
      ),
    )
  }

  const openAlertEditor = (code: string) => {
    setAlertEditingCode(code)
    setAlertDraft(alertToDraft(watchAlerts[code]))
    setAlertError('')
  }

  const closeAlertEditor = () => {
    setAlertEditingCode('')
    setAlertDraft(emptyAlertDraft())
    setAlertError('')
  }

  const dismissAlertToast = (id: string) => {
    setAlertToasts((prev) => prev.filter((toast) => toast.id !== id))
  }

  // 空字符串或非正数视为不启用；跌幅阈值存正数（输入 3 表示 -3%）
  const parsePositiveAlertValue = (value: string): number | null => {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const num = Number(trimmed)
    return Number.isFinite(num) && num > 0 ? num : null
  }

  const handleSaveAlert = () => {
    const code = alertEditingCode
    if (!code) return
    const rawValues = [
      alertDraft.targetPriceUp,
      alertDraft.targetPriceDown,
      alertDraft.gainPct,
      alertDraft.lossPct,
    ]
    if (rawValues.some((value) => value.trim() !== '' && !Number.isFinite(Number(value.trim())))) {
      setAlertError('提醒阈值请填写数字，例如 12.35 或 5。')
      return
    }
    const next: WatchAlert = {
      targetPriceUp: parsePositiveAlertValue(alertDraft.targetPriceUp),
      targetPriceDown: parsePositiveAlertValue(alertDraft.targetPriceDown),
      gainPct: parsePositiveAlertValue(alertDraft.gainPct),
      lossPct: parsePositiveAlertValue(alertDraft.lossPct),
    }
    setAlertError('')
    setWatchAlerts((prev) => {
      const copy = { ...prev }
      if (hasAnyAlert(next)) {
        copy[code] = next
      } else {
        delete copy[code]
      }
      return copy
    })
    // 修改条件后清空该标的的触发记录，让新条件可重新提醒
    alertFiredRef.current.fired[code] = {}
    closeAlertEditor()
  }

  const handleClearAlert = () => {
    const code = alertEditingCode
    if (!code) return
    setWatchAlerts((prev) => {
      if (!(code in prev)) return prev
      const copy = { ...prev }
      delete copy[code]
      return copy
    })
    delete alertFiredRef.current.fired[code]
    closeAlertEditor()
  }

  // 开启/关闭后台推送：开启后关闭浏览器也能收到提醒
  const handleTogglePush = async () => {
    if (pushBusy) return
    setPushBusy(true)
    setPushMessage('')
    try {
      if (pushState === 'subscribed') {
        await disablePush()
        pushSubscribedRef.current = false
        setPushState(await getPushState())
        setPushMessage('已关闭后台推送。')
      } else {
        const result = await enablePush()
        if (result.ok) {
          pushSubscribedRef.current = true
          setPushState('subscribed')
          setPushMessage('已开启后台推送：关闭浏览器后仍会收到提醒。')
        } else {
          setPushMessage(result.message ?? '开启后台推送失败。')
          setPushState(await getPushState())
        }
      }
    } finally {
      setPushBusy(false)
    }
  }

  const handleMoveWatchStock = (code: string) => {
    if (!activeGroup) return
    const targetId = moveTargets[code]
    const target = watchGroups.find((group) => group.id === targetId)
    if (!target || target.id === activeGroup.id) return
    if (
      target.id !== UNASSIGNED_GROUP_ID &&
      !target.codes.includes(code) &&
      target.codes.length >= MAX_GROUP_STOCKS
    ) {
      setWarning(`「${target.name}」已达到 ${MAX_GROUP_STOCKS} 个标的上限。`)
      return
    }
    setWatchGroups((prev) =>
      prev.map((group) => {
        if (group.id === activeGroup.id) {
          return { ...group, codes: group.codes.filter((item) => item !== code) }
        }
        if (group.id === target.id && !group.codes.includes(code)) {
          return { ...group, codes: [...group.codes, code] }
        }
        return group
      }),
    )
    setMoveTargets((prev) => {
      const next = { ...prev }
      delete next[code]
      return next
    })
    setActiveGroupId(target.id)
  }

  const handleExportWatchGroups = () => {
    downloadCsv(
      `自选分组_${todayText()}.csv`,
      serializeWatchGroupsCsv(
        watchGroups,
        (code) =>
          stockFlow?.stocks.find((stock) => stock.code === code)?.name ??
          stockNameOverrides[code] ??
          '',
      ),
    )
    setWatchGroupCsvNotice({
      kind: 'success',
      text: `已导出 ${watchGroups.length} 个分组、${watchGroups.reduce((sum, group) => sum + group.codes.length, 0)} 个标的。`,
    })
  }

  const handleImportWatchGroups = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) return

    try {
      const parsed = parseWatchGroupsCsv(await file.text())
      const result = mergeWatchGroups(watchGroups, parsed.groups, {
        unassignedGroupId: UNASSIGNED_GROUP_ID,
        unassignedGroupName: '未分组',
        maxGroupStocks: MAX_GROUP_STOCKS,
        createGroup: (index, name) => createWatchGroup(index, name),
      })
      setWatchGroups(result.groups)
      if (Object.keys(result.importedNames).length > 0) {
        setStockNameOverrides((prev) => ({ ...prev, ...result.importedNames }))
      }
      const skippedCount =
        parsed.invalidCount + result.duplicateCount + result.limitCount
      setWatchGroupCsvNotice({
        kind: skippedCount > 0 ? 'error' : 'success',
        text:
          `已合并 ${result.createdCount} 个新分组、导入 ${result.addedCount} 个标的` +
          (skippedCount > 0
            ? `；跳过 ${skippedCount} 行（重复 ${result.duplicateCount}、超出分组上限 ${result.limitCount}、无效 ${parsed.invalidCount}）。`
            : '。'),
      })
    } catch (error) {
      setWatchGroupCsvNotice({
        kind: 'error',
        text: `分组 CSV 导入失败：${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      input.value = ''
    }
  }

  const handleAddWatchGroup = () => {
    const groupCount = watchGroups.filter((group) => group.id !== UNASSIGNED_GROUP_ID).length
    const name = newGroupName.trim() || `分组 ${groupCount + 1}`
    const group = createWatchGroup(groupCount + 1, name)
    setWatchGroups((prev) => [...prev, group])
    setActiveGroupId(group.id)
    setCreatingGroup(false)
    setNewGroupName('')
  }

  const handleCancelAddGroup = () => {
    setCreatingGroup(false)
    setNewGroupName('')
  }

  const handleRenameWatchGroup = (id: string) => {
    const name = renameGroupName.trim()
    if (!name) {
      setWarning('标签名称不能为空。')
      return
    }
    if (
      watchGroups.some(
        (group) =>
          group.id !== id &&
          group.id !== UNASSIGNED_GROUP_ID &&
          group.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase(),
      )
    ) {
      setWarning(`已存在名为「${name}」的标签。`)
      return
    }
    setWatchGroups((prev) => prev.map((group) => (group.id === id ? { ...group, name } : group)))
    setRenamingGroupId('')
    setRenameGroupName('')
  }

  const handleCancelRenameWatchGroup = () => {
    setRenamingGroupId('')
    setRenameGroupName('')
  }

  const handleRemoveWatchGroup = (id: string) => {
    if (id === UNASSIGNED_GROUP_ID) return
    setPendingDeleteGroupId(id)
  }

  const handleConfirmRemoveWatchGroup = (moveStocksToUnassigned: boolean) => {
    const group = watchGroups.find((item) => item.id === pendingDeleteGroupId)
    if (!group || group.id === UNASSIGNED_GROUP_ID) {
      setPendingDeleteGroupId('')
      return
    }
    const unassigned = watchGroups.find((item) => item.id === UNASSIGNED_GROUP_ID)
    if (!unassigned) return

    const mergedCodes = [...new Set([...unassigned.codes, ...group.codes])]

    setWatchGroups((prev) => {
      const withoutDeleted = prev.filter((item) => item.id !== group.id)
      return moveStocksToUnassigned
        ? withoutDeleted.map((item) =>
            item.id === UNASSIGNED_GROUP_ID ? { ...item, codes: mergedCodes } : item,
          )
        : withoutDeleted
    })
    setPendingDeleteGroupId('')
    setActiveGroupId(UNASSIGNED_GROUP_ID)
  }

  const handleQueryYearHigh = useCallback(async (stock: ScoredStock) => {
    const symbol = toSymbol(stock.code)
    if (!symbol) {
      setWarning(`无法识别股票代码 ${stock.code}，暂时无法查询近一年最高价。`)
      return
    }

    setQueryingHighCode(stock.code)
    setWarning('')
    try {
      const { data, failed } = await fetchKlines([stock.code], 20)
      const highPrice1y = data[symbol]?.high1y
      if (highPrice1y === null || highPrice1y === undefined) {
        setWarning(
          failed.includes(symbol)
            ? `未能获取 ${stock.name} 的行情快照，请稍后重试。`
            : `${stock.name} 暂无可用的近一年最高价数据。`,
        )
        return
      }

      const updateHighPrice = (items: StockRecord[]) =>
        items.map((item) =>
          item.code === stock.code ? { ...item, highPrice1y } : item,
        )
      const updatedStocks = updateHighPrice(stocks)
      setStocks(updatedStocks)
      setMessage(
        `已查询 ${stock.name}（${stock.code}）近一年最高价：${highPrice1y.toFixed(2)}。`,
      )
    } catch (error) {
      setWarning(
        `查询近一年最高价失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    } finally {
      setQueryingHighCode((current) =>
        current === stock.code ? null : current,
      )
    }
  }, [stocks])

  const exactStockQuery = selectedStock &&
    [selectedStock.code, selectedStock.name].some(
      (value) => normalize(value) === normalize(stockQuery),
    )
    ? `${selectedStock.code}:${normalize(stockQuery)}`
    : null

  useEffect(() => {
    if (!selectedStock || !exactStockQuery) {
      lastAutoHighQueryRef.current = null
      return
    }
    if (lastAutoHighQueryRef.current === exactStockQuery) return

    const timer = window.setTimeout(() => {
      lastAutoHighQueryRef.current = exactStockQuery
      void handleQueryYearHigh(selectedStock)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [exactStockQuery, handleQueryYearHigh, selectedStock])

  const handleFileImport = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0]
    if (!file) return

    try {
      const text = await file.text()
      const parsed = parseCsv(text).filter((item) => item.code && item.name)
      if (parsed.length === 0) {
        setMessage('CSV 已读取，但未识别到有效股票行。')
        return
      }

      setStocks(parsed)
      setDataMeta(null)
      setWarning('')
      setMessage(`已导入 ${parsed.length} 条股票记录。`)
    } catch (error) {
      setMessage(`导入失败：${String(error)}`)
    } finally {
      event.target.value = ''
    }
  }

  const handleHoldingsImport = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0]
    if (!file) return

    try {
      const text = await file.text()
      const parsed = parseHoldingsCsv(text)
      if (parsed.length === 0) {
        setMessage('持仓 CSV 已读取，但未识别到有效持仓行。')
        return
      }

      setHoldingImports(parsed)
      setWarning('')
      setMessage(`已导入 ${parsed.length} 条持仓记录。`)
      setActiveView('portfolio')
    } catch (error) {
      setMessage(`持仓导入失败：${String(error)}`)
    } finally {
      event.target.value = ''
    }
  }

  const handleAddHolding = async () => {
    const code = normalizeCode(holdingCodeInput)
    const weight = toRatio(holdingWeightInput)
    const costPrice = holdingCostInput.trim()
      ? parseLooseNumber(holdingCostInput)
      : null
    const buyDate = holdingDateInput.trim()
      ? parseLooseDate(holdingDateInput)
      : null
    let addWarning = ''

    if (!code) {
      setWarning('请先输入 6 位股票代码。')
      return
    }
    if (weight === null) {
      setWarning('请填写有效的持仓占比，例如 3 或 3%。')
      return
    }
    if (holdingCostInput.trim() && costPrice === null) {
      setWarning('请填写有效的成本价，例如 12.36。')
      return
    }
    if (holdingDateInput.trim() && buyDate === null) {
      setWarning('请填写有效的买入日期，例如 2024-06-15。')
      return
    }

    let matched =
      scoredStocks.find((stock) => stock.code === code) ??
      stocks.find((stock) => stock.code === code)

    if (!matched) {
      setLoading(true)
      setWarning('')
      try {
        const fetched = await fetchStockByCode(
          code,
          (text) => setProgress(text),
        )
        if (fetched) {
          matched = fetched
          setProgress(`正在补齐 ${code} 的一年/三年低价…`)
          const { data } = await fetchKlines([code], config.klineDays)
          matched = applyKline([fetched], data)[0]
          const mergedStocks = [...stocks.filter((item) => item.code !== code), matched]
          setStocks(mergedStocks)
          setMarket(deriveMarketSnapshot(mergedStocks))
        } else {
          addWarning = `未找到股票 ${code} 的公开市场资料，将先按手动持仓保存。`
        }
      } catch (error) {
        addWarning =
          `未能自动补齐 ${code} 的股票资料：${
            error instanceof Error ? error.message : String(error)
          }。已先保存为手动持仓。`
      } finally {
        setLoading(false)
        setProgress('')
      }
    }

    setHoldingImports((current) => {
      const next = current.filter((item) => item.code !== code)
      return [
        ...next,
        {
          code,
          name: matched?.name ?? code,
          weight,
          costPrice,
          buyDate,
          source: 'manual',
        },
      ]
    })
    setHoldingCodeInput('')
    setHoldingWeightInput('')
    setHoldingCostInput('')
    setHoldingDateInput('')
    setWarning(addWarning)
    setMessage(
      `已添加持仓：${matched?.name ?? code}，持仓占比 ${(weight * 100).toFixed(2)}%，成本价 ${costPrice === null ? '未填写' : costPrice.toFixed(2)}。`,
    )
  }

  const handleDeleteHolding = (code: string) => {
    setHoldingImports((current) => current.filter((item) => item.code !== code))
    setMessage(`已移除持仓：${code}`)
  }

  const handleClearHoldings = () => {
    setHoldingImports([])
    setMessage('已清空当前持仓列表。')
  }

  const handleSaveAccountAmounts = () => {
    const parsedCash = parseLooseNumber(cashBalanceInput)
    if (parsedCash === null || parsedCash < 0) {
      setWarning('请填写有效的现金余额。')
      return
    }

    const rawTotal = totalAssetsInput.trim()
    let parsedTotal: number | null = null
    if (rawTotal) {
      parsedTotal = parseLooseNumber(rawTotal)
      if (parsedTotal === null || parsedTotal < 0) {
        setWarning('请填写有效的总资产，或留空改用持仓占比推算。')
        return
      }
      if (parsedTotal < parsedCash) {
        setWarning('总资产不能小于现金余额。')
        return
      }
    }

    setCashBalance(parsedCash)
    setCashBalanceInput(parsedCash.toFixed(2))
    setTotalAssets(parsedTotal)
    setTotalAssetsInput(parsedTotal === null ? '' : parsedTotal.toFixed(2))
    setWarning('')
    setMessage(
      parsedTotal === null
        ? `已更新现金余额：${parsedCash.toFixed(2)}，总资产改回按持仓占比推算。`
        : `已更新账户资金：现金 ${parsedCash.toFixed(2)}，总资产 ${parsedTotal.toFixed(2)}。`,
    )
  }

  const handleAddCapitalEvent = () => {
    const amount = parseLooseNumber(capitalAmountInput)
    if (!capitalDateInput) {
      setWarning('请选择资金变动日期。')
      return
    }
    if (amount === null || amount <= 0) {
      setWarning('请填写大于 0 的资金变动金额。')
      return
    }

    const event: CapitalEvent = {
      id: String(Date.now()),
      date: capitalDateInput,
      type: capitalTypeInput,
      amount,
      note: capitalNoteInput.trim(),
    }

    setCapitalEvents((current) => [event, ...current])
    setCashBalance((current) => Number((current + signedCapitalAmount(event)).toFixed(2)))
    setCapitalAmountInput('')
    setCapitalNoteInput('')
    setWarning('')
    setMessage(
      `已记录资金变动：${event.type} ${amount.toFixed(2)}，现金余额同步更新。`,
    )
  }

  const handleDeleteCapitalEvent = (id: string) => {
    setCapitalEvents((current) => {
      const target = current.find((item) => item.id === id)
      if (target) {
        setCashBalance((cash) =>
          Number((cash - signedCapitalAmount(target)).toFixed(2)),
        )
      }
      return current.filter((item) => item.id !== id)
    })
    setMessage('已移除一条资金变动记录，并回滚现金余额。')
  }

  const handleRestoreDemo = () => {
    setStocks(demoStocks)
    setMarket(defaultMarketSnapshot)
    setDataMeta(null)
    setWarning('')
    setMessage('已恢复为内置演示数据。')
  }

  const handleArchiveCurrent = () => {
    const snapshot: ArchiveSnapshot = {
      id: String(Date.now()),
      label: dataMeta
        ? `${dataMeta.tradeDate} ${dataMeta.total}只`
        : `本地快照 ${new Date().toLocaleTimeString('zh-CN')}`,
      createdAt: new Date().toLocaleString('zh-CN'),
      stocks,
      config,
      market,
      dataMeta,
    }
    const next = [snapshot, ...snapshots].slice(0, 6)
    persistSnapshots(next)
    setMessage(`已归档当前结果，共保留 ${next.length} 份快照。`)
    setActiveView('archives')
  }

  const handleRestoreSnapshot = (snapshot: ArchiveSnapshot) => {
    setStocks(snapshot.stocks)
    setConfig(snapshot.config)
    setMarket(snapshot.market)
    setDataMeta(snapshot.dataMeta)
    setWarning('')
    setMessage(`已恢复归档：${snapshot.label}`)
    setActiveView('overview')
  }

  const handleDeleteSnapshot = (id: string) => {
    const next = snapshots.filter((snapshot) => snapshot.id !== id)
    persistSnapshots(next)
  }

  const exportScoreTable = () => {
    const rows = scoredStocks.map((stock) => {
      const cash = cashFlowRisk(stock.operatingCashFlow, stock.parentNetProfit)
      return [
      stock.code,
      stock.name,
      stock.sector,
      stock.industry,
      stock.sourceIndustry ?? '',
      holdingWeightByCode.has(stock.code)
        ? ((holdingWeightByCode.get(stock.code) ?? 0) * 100).toFixed(2)
        : '',
      fixed(stock.mineScore, 0),
      fixed(stock.pb),
      fixed(stock.stockPbFloor),
      fixed(stock.pe),
      fixed(stock.price),
      percent(stock.gain1y),
      percent(stock.gain3y),
      fixed(stock.pbScore, 1),
      fixed(stock.peScore, 1),
      fixed(stock.priceScore, 1),
      fixed(stock.totalScore, 1),
      fixed(stock.winProbability, 1),
      fixed(stock.highPrice1y),
      fixed(stock.lowPrice1y),
      fixed(stock.lowPrice3y),
      yi(stock.marketCap),
      fixed(stock.debtRatio),
      fixed(stock.industryDebtMedian),
      fixed(stock.industryDebtMedianLimit),
      fixed(stock.dividendYield),
      fixed(stock.goodwillRatio),
      fixed(stock.pledgeRatio),
      fixed(
        stock.operatingCashFlow === null ? null : stock.operatingCashFlow / 1e8,
      ),
      fixed(
        stock.parentNetProfit === null ? null : stock.parentNetProfit / 1e8,
      ),
      fixed(
        stock.deductedNetProfit === null ? null : stock.deductedNetProfit / 1e8,
      ),
      cash.negative ? '为负' : fixed(cash.ratio),
      stock.eligible ? '通过' : '未通过',
      stock.notes.join(' / '),
      ]
    })
    downloadCsv(
      '大数评分表.csv',
      toCsv(
        [
          '代码',
          '名称',
          '行业',
          '细分',
          '原始行业',
          '持仓(%)',
          '扫雷宝',
          '当前市净率',
          '个股PB底',
          'PE',
          '现价',
          '一年涨幅(%)',
          '三年涨幅(%)',
          'PB得分',
          'PE得分',
          '涨幅得分',
          '三好学生评分',
          '绝对胜算概率(%)',
          '近一年最高价',
          '一年内最低价',
          '三年内最低价',
          '总市值(亿)',
          '资产负债率(%)',
          '行业资产负债率中位数(%)',
          '行业资产负债率宽容上限(%)',
          '股息率(%)',
          '商誉占净资产(%)',
          '股权质押比例(%)',
          '经营活动现金流(亿)',
          '归母净利润(亿)',
          '扣非净利润(亿)',
          '现金含量',
          '是否通过',
          '风险提示',
        ],
        rows,
      ),
    )
  }

  const exportPortfolio = () => {
    const rows = holdingDetails.map((item) => {
      return [
        item.code,
        item.name,
        item.sector,
        item.industry,
        item.score > 0 ? fixed(item.score, 1) : '',
        fixed(item.winProbability, 1),
        item.weightKnown ? (item.targetWeight * 100).toFixed(2) : '',
        fixed(item.costPrice),
        fixed(item.price),
        item.buyDate ?? '',
        item.sourceLabel,
      ]
    })
    downloadCsv(
      '当前持仓.csv',
      toCsv(
        [
          '代码',
          '名称',
          '行业',
          '细分',
          '三好学生评分',
          '绝对胜算概率(%)',
          '持仓占比(%)',
          '成本价',
          '现价',
          '买入日期',
          '来源',
        ],
        rows,
      ),
    )
  }

  const exportIndustryTable = () => {
    const rows = industrySummaries.map((item) => [
      item.industry,
      item.stockCount,
      item.eligibleCount,
      fixed(item.avgDebtRatio, 1),
      fixed(item.pbGain, 1),
      fixed(item.pbFloor),
      fixed(item.pb),
      fixed(item.pe),
      yi(item.marketCap),
      yi(item.netAsset),
      item.bestStockCode ?? '',
      item.bestStockName ?? '',
    ])
    downloadCsv(
      '细分行业汇总.csv',
      toCsv(
        [
          '细分行业',
          '股票数',
          '通过筛选数',
          '资产负债率(%)',
          'PB涨幅(%)',
          'PB底',
          'PB',
          'PE',
          '总市值(亿)',
          '净资产(亿)',
          '行业高分股代码',
          '行业高分股名称',
        ],
        rows,
      ),
    )
  }

  const stockDiagnosis = useMemo(() => {
    if (!selectedStock) return []
    const inPortfolio = portfolio.find((item) => item.code === selectedStock.code)
    if (inPortfolio) {
      return [
        `已入选推荐组合，目标权重 ${(inPortfolio.targetWeight * 100).toFixed(2)}%。`,
        inPortfolio.reason,
      ]
    }

    const reasons = explainStockExclusion(selectedStock, config)
    if (reasons.length > 0) return reasons

    const industryHolding = recommendedPortfolioSummaries.find(
      (item) => item.industry === selectedStock.industry,
    )
    if (
      industryHolding &&
      industryHolding.targetWeight >= config.maxIndustryWeight - 0.0001
    ) {
      return ['该细分行业在推荐组合中已达到单行业上限，优先保留排名更高的股票。']
    }
    if (exposure >= config.maxEquityExposure - 0.0001) {
      return ['推荐组合总权益仓位已满，当前股票虽合格但未进入前排持仓位。']
    }
    return ['当前未入选，通常是排序落后于更高分股票。']
  }, [config, exposure, portfolio, recommendedPortfolioSummaries, selectedStock])

  const overviewSection = (
    <>
      <header className="hero">
        <div>
          <span className="eyebrow">大数选股管理工具</span>
          <h1>三好学生评分驱动的选股与组合管理</h1>
          <p className="hero-text">
            评分算法还原自「大数模拟器」：PB、PE、一年内价格低点涨幅各 100
            分，满分 {MAX_SCORE} 分，绝对胜算概率 = 总分 / 3。
          </p>
          <div className="hero-tags">
            <span>全市场最新数据</span>
            <span>三好学生评分</span>
            <span>细分行业</span>
            <span>归档与 AI 摘要</span>
          </div>
        </div>

        <div className="hero-panel">
          <div className="metric-card accent">
            <span>市场状态</span>
            <strong>{marketSummary.label}</strong>
            <p>{marketSummary.description}</p>
          </div>
          <div className="metric-grid">
            <div className="metric-card">
              <span>候选股票</span>
              <strong>{stocks.length}</strong>
            </div>
            <div className="metric-card">
              <span>通过筛选</span>
              <strong>{eligibleStocks.length}</strong>
            </div>
            <div className="metric-card">
              <span>建议持仓数</span>
              <strong>{portfolio.length}</strong>
            </div>
            <div className="metric-card">
              <span>建议权益仓位</span>
              <strong>{(exposure * 100).toFixed(1)}%</strong>
            </div>
          </div>
        </div>
      </header>
    </>
  )

  const realtimeSection = (
    <>
      <header className="hero">
        <div>
          <span className="eyebrow">大盘实时行情</span>
          <h1>市场实时资金与点位</h1>
          <p className="hero-text">
            聚合上证指数点位与沪深核心资金流向，每 30~60 秒自动刷新，只呈现当下的市场位置与资金动向。
          </p>
          <div className="hero-tags">
            <span>上证点位定仓位</span>
            <span>主力/超大单/散户资金</span>
            <span>与上一交易日对比</span>
            <span>总成交额</span>
          </div>
        </div>
      </header>

      <section className="panel index-position-panel">
        <div className="section-title">
          <h2>上证点位定仓位</h2>
          <p>
            大数投资「按点位定仓位」：越跌仓位越重，只应对不预测。下标按上证指数每
            100 点一档给出建议权益仓位，并高亮当前所在档位，作为整体仓位的参考刻度。
          </p>
        </div>

        <div className="index-position-body">
          <div className="index-position-summary">
            <div className="metric-card accent">
              <span>上证指数</span>
              <strong>
                {indexSnapshot?.price != null
                  ? indexSnapshot.price.toFixed(2)
                  : indexLoading
                    ? '加载中…'
                    : '—'}
              </strong>
              <p>
                {indexBand
                  ? `落在 ${indexBand.label} 档，理论上限仓位 ${indexBand.maxPct}%。` +
                    (lowerIndexBand
                      ? ` 若继续跌至 ${lowerIndexBand.label} 区间，仓位上限可提高到 ${lowerIndexBand.maxPct}%；`
                      : ' ') +
                    (upperIndexBand
                      ? `反之反弹至 ${upperIndexBand.label} 区间应减回 ${upperIndexBand.maxPct}%。`
                      : '')
                  : '暂无上证指数数据，正在自动获取。'}
              </p>
            </div>

            <div className="metric-grid">
              <div className="metric-card">
                <span>当前档位</span>
                <strong>{indexBand ? indexBand.label : '—'}</strong>
              </div>
              <div className="metric-card">
                <span>按点位建议仓位</span>
                <strong>
                  {indexBand
                    ? indexBand.minPct === indexBand.maxPct
                      ? `${indexBand.maxPct}%`
                      : `${indexBand.minPct}% – ${indexBand.maxPct}%`
                    : '—'}
                </strong>
              </div>
              <div className="metric-card">
                <span>近一年高</span>
                <strong>{indexSnapshot?.high1y?.toFixed(0) ?? '—'}</strong>
              </div>
              <div className="metric-card">
                <span>近一年低</span>
                <strong>{indexSnapshot?.low1y?.toFixed(0) ?? '—'}</strong>
              </div>
            </div>

            <div className="index-auto-refresh" role="status">
              <span
                className={`index-refresh-indicator${indexLoading ? ' loading' : ''}`}
                aria-hidden="true"
              />
              <span>
                自动刷新：每 {INDEX_REFRESH_INTERVAL_MS / 1000} 秒
                {indexLoading
                  ? ' · 正在更新'
                  : indexUpdatedAt
                    ? ` · 最近更新 ${indexUpdatedAt.toLocaleTimeString('zh-CN', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}`
                    : ' · 等待首次更新'}
              </span>
            </div>
          </div>

          <div className="table-wrap sticky-head index-position-table-wrap">
            <table className="index-position-table">
              <thead>
                <tr>
                  <th>上证指数区间</th>
                  <th>建议投资比例</th>
                </tr>
              </thead>
              <tbody>
                {INDEX_POSITION_BANDS.map((band) => (
                  <tr
                    key={band.label}
                    className={band === indexBand ? 'active' : undefined}
                  >
                    <td>{band.label}</td>
                    <td>
                      {band.minPct === band.maxPct
                        ? `${band.maxPct}%`
                        : `${band.minPct}% – ${band.maxPct}%`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* 资金流向面板 */}
      <section className="panel">
        <div className="section-title">
          <h2>资金流向</h2>
          <p>
            数据来源：东方财富，每 {CAPITAL_FLOW_REFRESH_MS / 1000} 秒刷新。展示今日主力、超大单（机构）、小单（散户）净流入，并与上一交易日对比。
            {capitalFlowUpdatedAt
              ? ` 最近更新 ${capitalFlowUpdatedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
              : ''}
          </p>
        </div>

        {!capitalFlow ? (
          <p className="muted">正在加载资金流向数据…</p>
        ) : !capitalFlow.isTradingDay ? (
          <p className="muted">今日休市，无实时资金流向数据。</p>
        ) : (
          <>
            {/* 同花顺风格：主要指数行情卡片横排 */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, 1fr)',
                gap: '12px',
                marginBottom: '16px',
              }}
            >
              {capitalFlow.indices.map((idx) => {
                  const isUp = (idx.changePct ?? 0) > 0
                  const isDown = (idx.changePct ?? 0) < 0
                  const color = isUp ? '#ef4444' : isDown ? '#22c55e' : 'inherit'
                  const amountYi = idx.amount != null ? idx.amount / 1e8 : null
                  return (
                    <div
                      key={idx.code}
                      style={{
                        background: 'rgba(255,255,255,0.03)',
                        border: '1px solid rgba(255,255,255,0.08)',
                        borderRadius: '10px',
                        padding: '14px 16px',
                      }}
                    >
                      <div style={{ fontSize: '13px', opacity: 0.7, marginBottom: '6px' }}>
                        {idx.name}
                      </div>
                      <div
                        style={{
                          fontSize: '28px',
                          fontWeight: 700,
                          color,
                          lineHeight: 1.2,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {idx.price != null ? idx.price.toFixed(2) : '—'}
                      </div>
                      <div style={{ fontSize: '13px', color, marginTop: '4px', fontVariantNumeric: 'tabular-nums' }}>
                        {idx.change != null
                          ? `${idx.change > 0 ? '+' : ''}${idx.change.toFixed(2)}`
                          : '—'}
                        {'  '}
                        {idx.changePct != null
                          ? `${idx.changePct > 0 ? '+' : ''}${idx.changePct.toFixed(2)}%`
                          : '—'}
                      </div>
                      <div style={{ fontSize: '12px', opacity: 0.5, marginTop: '6px' }}>
                        成交额 {amountYi != null ? `${amountYi.toFixed(0)}亿` : '—'}
                      </div>
                    </div>
                  )
                })}
            </div>

            {/* 沪深两市合计（上证+深证） */}
            {(() => {
              const total = capitalFlow.marketTotal
              const totalDims: { label: string; today: number | null; yest: number | null; yestDate: string; highlight?: boolean; isAmount?: boolean }[] = [
                { label: '主力净流入', today: total.today?.mainNet ?? null, yest: total.yesterday?.mainNet ?? null, yestDate: total.yesterday?.date ?? '' },
                { label: '超大单', today: total.today?.superLargeNet ?? null, yest: total.yesterday?.superLargeNet ?? null, yestDate: total.yesterday?.date ?? '' },
                { label: '小单(散户)', today: total.today?.smallNet ?? null, yest: total.yesterday?.smallNet ?? null, yestDate: total.yesterday?.date ?? '' },
                { label: '合计净流入', today: total.today?.combined ?? null, yest: total.yesterday?.combined ?? null, yestDate: total.yesterday?.date ?? '', highlight: true },
                { label: '总成交额', today: total.today?.amount ?? null, yest: total.yesterday?.amount ?? null, yestDate: total.yesterday?.date ?? '', isAmount: true },
              ]
              return (
                <div
                  style={{
                    background: 'rgba(59,130,246,0.08)',
                    border: '1px solid rgba(59,130,246,0.35)',
                    borderRadius: '10px',
                    padding: '14px 16px',
                    marginBottom: '12px',
                  }}
                >
                  <div style={{ fontWeight: 700, marginBottom: '10px', fontSize: '15px', color: '#60a5fa' }}>
                    沪深两市（上证+深证）
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: '16px' }}>
                    {totalDims.map((d) => {
                      const todayYi = d.today !== null ? d.today / 1e8 : null
                      const yestYi = d.yest !== null ? d.yest / 1e8 : null
                      const diffYest =
                        todayYi !== null && yestYi !== null ? todayYi - yestYi : null
                      // 成交额今日值用中性色；净流入今日值按正负着色
                      const todayColor = d.isAmount
                        ? 'inherit'
                        : todayYi !== null
                          ? todayYi > 0
                            ? '#ef4444'
                            : todayYi < 0
                              ? '#22c55e'
                              : 'inherit'
                          : 'inherit'
                      const colorFor = (v: number | null) =>
                        v !== null
                          ? v > 0
                            ? '#ef4444'
                            : v < 0
                              ? '#22c55e'
                              : 'inherit'
                          : 'inherit'
                      return (
                        <div
                          key={d.label}
                          style={
                            d.highlight
                              ? {
                                  background: 'rgba(250,204,21,0.08)',
                                  border: '1px solid rgba(250,204,21,0.4)',
                                  borderRadius: '8px',
                                  padding: '8px 10px',
                                }
                              : d.isAmount
                                ? {
                                    background: 'rgba(96,165,250,0.08)',
                                    border: '1px solid rgba(96,165,250,0.3)',
                                    borderRadius: '8px',
                                    padding: '8px 10px',
                                  }
                                : undefined
                          }
                        >
                          <div style={{ opacity: 0.7, fontSize: '12px', marginBottom: '2px', fontWeight: d.highlight || d.isAmount ? 700 : 400 }}>{d.label}</div>
                          <div style={{ color: todayColor, fontWeight: 700, fontSize: '20px' }}>
                            {todayYi !== null
                              ? `${d.isAmount ? '' : todayYi > 0 ? '+' : ''}${todayYi.toFixed(2)}亿`
                              : '—'}
                          </div>
                          {diffYest !== null && (
                            <div style={{ color: colorFor(diffYest), fontSize: '12px' }}>
                              {diffYest > 0 ? '↑' : diffYest < 0 ? '↓' : '→'}{' '}
                              {Math.abs(diffYest).toFixed(2)}亿
                              {d.yestDate ? `（昨${d.yestDate.slice(5)}）` : ''}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })()}

            {/* 指数 K 线图：支持切换查看各指数近 60 日走势 + 成交量 */}
            <div
              style={{
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: '10px',
                padding: '14px 16px',
                marginBottom: '12px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '10px',
                  flexWrap: 'wrap',
                  gap: '8px',
                }}
              >
                <div style={{ fontWeight: 700, fontSize: '15px', color: '#93c5fd' }}>
                  沪深双创资金趋势
                  <span style={{ fontWeight: 400, fontSize: '12px', opacity: 0.6, marginLeft: '8px' }}>
                    上证 + 深证 + 创业板 主力 / 超大单 / 小单净流入
                  </span>
                </div>
              </div>
              {hsccCapitalFlow.series.length > 0 || hsccCapitalFlow.intradaySeries.length > 0 ? (
                <CapitalFlowLineChart
                  series={hsccCapitalFlow.series}
                  intradaySeries={hsccCapitalFlow.intradaySeries}
                  height={260}
                />
              ) : (
                <p className="muted" style={{ margin: '12px 0' }}>暂无资金流数据。</p>
              )}
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, 1fr)',
                gap: '12px',
              }}
            >
            {capitalFlow.indices.map((idx) => {
              const dims: { label: string; today: number | null }[] = [
                { label: '主力', today: idx.today?.mainNet ?? null },
                { label: '超大单', today: idx.today?.superLargeNet ?? null },
                { label: '小单', today: idx.today?.smallNet ?? null },
              ]
              return (
                <div
                  key={idx.code}
                  style={{
                    background: 'rgba(255,255,255,0.04)',
                    borderRadius: '8px',
                    padding: '12px',
                    border: '1px solid rgba(255,255,255,0.08)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '8px' }}>
                    <div style={{ fontWeight: 600, fontSize: '14px' }}>
                      {idx.name}
                    </div>
                    <div style={{ display: 'flex', gap: '10px', fontSize: '11px' }}>
                      {dims.map((d) => {
                        const todayYi = d.today !== null ? d.today / 1e8 : null
                        const color =
                          todayYi !== null
                            ? todayYi > 0
                              ? '#ef4444'
                              : todayYi < 0
                                ? '#22c55e'
                                : 'inherit'
                            : 'inherit'
                        return (
                          <span key={d.label} style={{ opacity: 0.85 }}>
                            {d.label}{' '}
                            <span style={{ color, fontWeight: 600 }}>
                              {todayYi !== null ? `${todayYi > 0 ? '+' : ''}${todayYi.toFixed(1)}亿` : '—'}
                            </span>
                          </span>
                        )
                      })}
                    </div>
                  </div>
                  <CapitalFlowLineChart
                    series={idx.series ?? []}
                    intradaySeries={idx.intradaySeries ?? []}
                    height={170}
                  />
                </div>
              )
            })}
          </div>
          </>
        )}
      </section>

      {/* 个股资金流向（自选分组） */}
      <section className="panel">
        <div className="section-title">
          <h2>个股 / ETF 资金流向</h2>
          <p>
            数据来源：东方财富，每 {STOCK_FLOW_REFRESH_MS / 1000}{' '}
            秒刷新。按分组管理自选标的，仅<strong>当前分组</strong>
            中的股票会查询并展示其主力、超大单、大单、中单、小单净流入与主力净占比。
            {stockFlowUpdatedAt
              ? ` 最近更新 ${stockFlowUpdatedAt.toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}`
              : ''}
          </p>
        </div>

        <div className="action-row" style={{ flexWrap: 'wrap' }}>
          {watchGroups.map((group) => (
            <button
              key={group.id}
              type="button"
              className={group.id === activeGroup?.id ? undefined : 'button-secondary'}
              onClick={() => setActiveGroupId(group.id)}
            >
              {group.name}（{group.codes.length}
              {group.id === UNASSIGNED_GROUP_ID ? '' : `/${MAX_GROUP_STOCKS}`}）
            </button>
          ))}
          {!creatingGroup && !renamingGroupId && (
            <button
              type="button"
              className="button-secondary"
              onClick={() => {
                setNewGroupName('')
                setCreatingGroup(true)
              }}
            >
              ＋ 新建分组
            </button>
          )}
          {!creatingGroup &&
            !renamingGroupId &&
            activeGroup?.id !== UNASSIGNED_GROUP_ID && (
              <button
                type="button"
                className="button-secondary"
                onClick={() => {
                  setRenameGroupName(activeGroup?.name ?? '')
                  setRenamingGroupId(activeGroup?.id ?? '')
                }}
              >
                重命名标签
              </button>
            )}
          <button
            type="button"
            className="button-secondary"
            onClick={handleExportWatchGroups}
          >
            导出分组 CSV
          </button>
          <label className="file-button">
            导入分组 CSV
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={handleImportWatchGroups}
            />
          </label>
        </div>
        {watchGroupCsvNotice && (
          <p
            className={`helper-text${watchGroupCsvNotice.kind === 'error' ? ' error' : ''}`}
            role="status"
          >
            {watchGroupCsvNotice.text}
          </p>
        )}
        <p className="helper-text">
          导入会按分组名称合并，不覆盖现有内容；重复标的自动跳过，普通分组仍最多 15 个标的。「未分组」不限数量。
          CSV 列为 group_name、code、stock_name，空代码行用于保留空分组。
        </p>

        {pendingDeleteGroup && (
          <div className="watch-group-delete-overlay">
            <div
              className="watch-group-delete-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="watch-group-delete-title"
            >
              <div>
                <strong id="watch-group-delete-title">
                  删除标签「{pendingDeleteGroup.name}」？
                </strong>
                <p>
                  该标签包含 {pendingDeleteGroup.codes.length} 个标的。请选择如何处理：
                  移入未分组（{unassignedGroup?.codes.length ?? 0} 个，不限数量），
                  或连同标签及其中标的一起删除。
                </p>
              </div>
              <div className="action-row">
                <button
                  type="button"
                  onClick={() => handleConfirmRemoveWatchGroup(true)}
                >
                  移入未分组并删除标签
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => handleConfirmRemoveWatchGroup(false)}
                >
                  删除标签及其中股票
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => setPendingDeleteGroupId('')}
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        )}

        {alertEditingCode && (
          <div className="watch-group-delete-overlay">
            <div
              className="watch-group-delete-dialog alert-config-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="watch-alert-title"
            >
              <div className="alert-dialog-head">
                <div>
                  <strong id="watch-alert-title">设置提醒</strong>
                  <span className="alert-dialog-subject">
                    {stockFlow?.stocks.find((s) => s.code === alertEditingCode)?.name ??
                      stockNameOverrides[alertEditingCode] ??
                      alertEditingCode}
                    {' · '}
                    {alertEditingCode}
                  </span>
                </div>
                <button
                  type="button"
                  className="alert-dialog-close"
                  onClick={closeAlertEditor}
                  aria-label="关闭"
                >
                  ×
                </button>
              </div>
              <p className="alert-dialog-desc">
                价格或涨跌幅达到阈值时，页面右下角会弹出提醒卡片；开启浏览器通知后还会收到系统推送。
                每个条件<strong>当日只提醒一次</strong>，留空表示不启用该项。
              </p>
              <div className="alert-config-grid">
                <label>
                  <span>目标价（涨到或高于）</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    inputMode="decimal"
                    value={alertDraft.targetPriceUp}
                    onChange={(event) =>
                      setAlertDraft((prev) => ({ ...prev, targetPriceUp: event.target.value }))
                    }
                    placeholder="如 12.35"
                  />
                </label>
                <label>
                  <span>目标价（跌到或低于）</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    inputMode="decimal"
                    value={alertDraft.targetPriceDown}
                    onChange={(event) =>
                      setAlertDraft((prev) => ({ ...prev, targetPriceDown: event.target.value }))
                    }
                    placeholder="如 9.8"
                  />
                </label>
                <label>
                  <span>当日涨幅达到（%）</span>
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    inputMode="decimal"
                    value={alertDraft.gainPct}
                    onChange={(event) =>
                      setAlertDraft((prev) => ({ ...prev, gainPct: event.target.value }))
                    }
                    placeholder="如 5 表示 +5%"
                  />
                </label>
                <label>
                  <span>当日跌幅达到（%）</span>
                  <input
                    type="number"
                    min="0"
                    step="0.1"
                    inputMode="decimal"
                    value={alertDraft.lossPct}
                    onChange={(event) =>
                      setAlertDraft((prev) => ({ ...prev, lossPct: event.target.value }))
                    }
                    placeholder="如 3 表示 -3%"
                  />
                </label>
              </div>
              <div className="alert-permission-row">
                <span className="alert-permission-label">后台推送</span>
                <span className={`alert-permission-badge ${pushState}`}>
                  {pushState === 'subscribed'
                    ? '已开启（关闭浏览器也能提醒）'
                    : pushState === 'granted'
                      ? '已授权，待订阅'
                      : pushState === 'denied'
                        ? '已被浏览器拒绝'
                        : pushState === 'unsupported'
                          ? '当前浏览器不支持'
                          : '未开启（仅页内提醒）'}
                </span>
                {pushState === 'denied' ? (
                  <span className="alert-permission-hint">
                    请在浏览器站点设置中允许通知后重试
                  </span>
                ) : pushState === 'unsupported' ? (
                  <span className="alert-permission-hint">需 HTTPS；手机端可「添加到主屏幕」后开启</span>
                ) : (
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={pushBusy}
                    onClick={handleTogglePush}
                  >
                    {pushBusy
                      ? '处理中…'
                      : pushState === 'subscribed'
                        ? '关闭后台推送'
                        : '开启后台推送'}
                  </button>
                )}
              </div>
              {pushMessage && <p className="helper-text">{pushMessage}</p>}
              {alertError && <p className="helper-text error">{alertError}</p>}
              <div className="action-row alert-dialog-actions">
                <button type="button" onClick={handleSaveAlert}>
                  保存
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  onClick={handleClearAlert}
                >
                  清除该项提醒
                </button>
                <button type="button" className="button-secondary" onClick={closeAlertEditor}>
                  取消
                </button>
              </div>
            </div>
          </div>
        )}

        {creatingGroup && (
          <div className="watch-group-edit-controls">
            <label className="inline-search">
              <span>分组名称</span>
              <input
                value={newGroupName}
                autoFocus
                onChange={(event) => setNewGroupName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') handleAddWatchGroup()
                  if (event.key === 'Escape') handleCancelAddGroup()
                }}
                placeholder={`分组 ${namedGroupCount + 1}`}
              />
            </label>
            <button type="button" onClick={handleAddWatchGroup}>
              确定
            </button>
            <button type="button" className="button-secondary" onClick={handleCancelAddGroup}>
              取消
            </button>
          </div>
        )}
        {renamingGroupId && (
          <div className="watch-group-edit-controls">
            <label className="inline-search">
              <span>标签名称</span>
              <input
                value={renameGroupName}
                autoFocus
                onChange={(event) => setRenameGroupName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') handleRenameWatchGroup(renamingGroupId)
                  if (event.key === 'Escape') handleCancelRenameWatchGroup()
                }}
                placeholder="输入标签名称"
              />
            </label>
            <button
              type="button"
              onClick={() => handleRenameWatchGroup(renamingGroupId)}
            >
              保存名称
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={handleCancelRenameWatchGroup}
            >
              取消
            </button>
          </div>
        )}

        <div className="stock-flow-controls">
          <label className="stock-flow-search-field">
            <span>股票代码或名称</span>
            <input
              value={watchlistInput}
              onChange={(event) => {
                setWatchlistInput(event.target.value)
                setStockSearchMatches([])
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleAddWatchStock()
              }}
              placeholder="例如 600036、招商银行、通信ETF国泰"
            />
          </label>
          <button
            type="button"
            onClick={handleAddWatchStock}
            disabled={stockSearchLoading}
          >
            {stockSearchLoading
              ? '搜索中...'
              : `添加到「${activeGroup?.name ?? '分组'}」`}
          </button>
          {activeGroup?.id !== UNASSIGNED_GROUP_ID && (
            <button
              type="button"
              className="button-secondary"
              onClick={() => activeGroup && handleRemoveWatchGroup(activeGroup.id)}
            >
              删除当前标签
            </button>
          )}
        </div>
        {stockSearchMatches.length > 0 && (
          <div className="action-row" aria-label="股票搜索结果">
            <span>请选择标的：</span>
            {stockSearchMatches.map((stock) => (
              <button
                key={stock.code}
                type="button"
                className="button-secondary"
                onClick={() => addWatchStockCode(stock.code, stock.name)}
              >
                {stock.name}（{stock.code} · {stock.category}）
              </button>
            ))}
          </div>
        )}
        <p className="helper-text">
          可输入 6 位股票/ETF 代码、板块代码（如 BK0475）或名称；名称匹配多个标的时请选择正确项。「未分组」不限数量，其他标签每组最多{' '}
          {MAX_GROUP_STOCKS} 个标的；分组与自选列表保存在本地浏览器。
        </p>

        {stockFlow?.flowStale && (
          <p className="helper-text error">
            资金流指标（主力/超大单/大单/中单/小单净额与主力净占比）为上一交易日
            {stockFlow.flowDate ? `（${stockFlow.flowDate}）` : ''}
            数据（东财实时接口不可用时回退）；最新价与涨跌幅为实时。
          </p>
        )}

        <div className="table-wrap">
          <table className="stock-capital-flow-table">
            <thead>
              <tr>
                <th>代码</th>
                <th>名称</th>
                <th>最新价</th>
                <th>涨跌幅</th>
                <th>主力净流入</th>
                <th>主力净占比</th>
                <th>超大单</th>
                <th>大单</th>
                <th>中单</th>
                <th>小单</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {activeGroupCodes.map((code) => {
                const item = stockFlow?.stocks.find((s) => s.code === code)
                return (
                  <tr key={code}>
                    <td>{code}</td>
                    <td>{item?.name ?? stockNameOverrides[code] ?? '—'}</td>
                    <td>{item?.price != null ? item.price.toFixed(4) : '—'}</td>
                    <td style={{ color: netColor(item?.changePct ?? null) }}>
                      {item?.changePct != null
                        ? `${item.changePct > 0 ? '+' : ''}${item.changePct.toFixed(2)}%`
                        : '—'}
                    </td>
                    <td style={{ color: netColor(item?.mainNet ?? null) }}>
                      {formatYi(item?.mainNet ?? null)}
                    </td>
                    <td style={{ color: netColor(item?.mainPct ?? null) }}>
                      {item?.mainPct != null
                        ? `${item.mainPct > 0 ? '+' : ''}${item.mainPct.toFixed(2)}%`
                        : '—'}
                    </td>
                    <td style={{ color: netColor(item?.superLargeNet ?? null) }}>
                      {formatYi(item?.superLargeNet ?? null)}
                    </td>
                    <td style={{ color: netColor(item?.largeNet ?? null) }}>
                      {formatYi(item?.largeNet ?? null)}
                    </td>
                    <td style={{ color: netColor(item?.mediumNet ?? null) }}>
                      {formatYi(item?.mediumNet ?? null)}
                    </td>
                    <td style={{ color: netColor(item?.smallNet ?? null) }}>
                      {formatYi(item?.smallNet ?? null)}
                    </td>
                    <td>
                      <div className="stock-move-controls">
                        <button
                          type="button"
                          className={`button-secondary${hasAnyAlert(watchAlerts[code]) ? ' alert-configured' : ''}`}
                          onClick={() => openAlertEditor(code)}
                          title={
                            hasAnyAlert(watchAlerts[code])
                              ? '已设置提醒，点击修改'
                              : '设置价格/涨跌幅提醒'
                          }
                        >
                          提醒{hasAnyAlert(watchAlerts[code]) ? ' ●' : ''}
                        </button>
                        <select
                          aria-label={`移动 ${item?.name ?? code} 到标签`}
                          value={moveTargets[code] ?? ''}
                          onChange={(event) =>
                            setMoveTargets((prev) => ({
                              ...prev,
                              [code]: event.target.value,
                            }))
                          }
                        >
                          <option value="">选择目标标签</option>
                          {watchGroups
                            .filter((group) => group.id !== activeGroup?.id)
                            .map((group) => (
                              <option key={group.id} value={group.id}>
                                {group.name}
                              </option>
                            ))}
                        </select>
                        <button
                          type="button"
                          className="button-secondary"
                          disabled={!moveTargets[code]}
                          onClick={() => handleMoveWatchStock(code)}
                        >
                          移动
                        </button>
                        <button
                          type="button"
                          className="risk-trigger"
                          onClick={() => handleRemoveWatchStock(code)}
                        >
                          移除
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
              {activeGroupCodes.length === 0 && (
                <tr>
                  <td colSpan={11}>
                    当前分组暂无标的。请在上方输入股票/ETF代码或名称添加到「
                    {activeGroup?.name ?? '分组'}」。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 资金方向估算（实验性代理指标）：与上方分组联动，仅供内部观察 */}
      <section className="panel">
        <div className="section-title">
          <h2>
            资金方向估算
            <span className="tag-experimental">实验</span>
          </h2>
          <p>
            用公开的 1 分钟分时数据按 CLV（收盘在高低区间中的位置）加权成交额，估算当前分组标的的
            <strong>买卖压力方向与强度</strong>：日内/近 15 分钟分别展示净强度及流入、流出压力（0–100%），
            净强度 = 流入压力 − 流出压力。
            该指标为<strong>聚合分时数据估算的代理值，不是真实主力资金，也不含逐笔 Level-2，无法识别拆单/暗盘资金，亦不用于预测涨跌</strong>
            ，压力百分比不代表实际资金金额，仅作内部方向观察。
            {capitalDirectionUpdatedAt
              ? ` 最近更新 ${capitalDirectionUpdatedAt.toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}`
              : ''}
          </p>
        </div>

        <div className="table-wrap">
          <table className="capital-direction-table">
            <thead>
              <tr>
                <th>代码</th>
                <th>名称</th>
                <th>估算方向</th>
                <th>日内净强度</th>
                <th>日内流入压力</th>
                <th>日内流出压力</th>
                <th>近 15 分钟净强度</th>
                <th>近 15 分钟流入压力</th>
                <th>近 15 分钟流出压力</th>
                <th>今日成交额</th>
                <th>与主力资金</th>
              </tr>
            </thead>
            <tbody>
              {activeGroupCodes.map((code) => {
                const dir = capitalDirection?.items.find((item) => item.code === code)
                const stock = stockFlow?.stocks.find((s) => s.code === code)
                const mainNet = stock?.mainNet ?? null
                const sameDir =
                  dir?.norm != null && mainNet != null
                    ? Math.sign(dir.norm) === Math.sign(mainNet)
                    : null
                return (
                  <tr key={code}>
                    <td>{code}</td>
                    <td>{stock?.name ?? '—'}</td>
                    <td style={{ color: netColor(dir?.norm ?? null) }}>
                      {directionLabel[dir?.direction ?? 'unknown']}
                    </td>
                    <td style={{ color: netColor(dir?.norm ?? null) }}>
                      {dir?.norm != null
                        ? `${dir.norm > 0 ? '+' : ''}${dir.norm.toFixed(3)}`
                        : '—'}
                    </td>
                    <td style={{ color: netColor(dir?.inflowStrength ?? null) }}>
                      {pressureView(dir?.inflowStrength ?? null)}
                    </td>
                    <td
                      style={{
                        color:
                          dir?.outflowStrength == null
                            ? 'inherit'
                            : netColor(-dir.outflowStrength),
                      }}
                    >
                      {pressureView(dir?.outflowStrength ?? null)}
                    </td>
                    <td style={{ color: netColor(dir?.recentNorm ?? null) }}>
                      {dir?.recentNorm != null
                        ? `${dir.recentNorm > 0 ? '+' : ''}${dir.recentNorm.toFixed(3)}`
                        : '—'}
                    </td>
                    <td
                      style={{ color: netColor(dir?.recentInflowStrength ?? null) }}
                    >
                      {pressureView(dir?.recentInflowStrength ?? null)}
                    </td>
                    <td
                      style={{
                        color:
                          dir?.recentOutflowStrength == null
                            ? 'inherit'
                            : netColor(-dir.recentOutflowStrength),
                      }}
                    >
                      {pressureView(dir?.recentOutflowStrength ?? null)}
                    </td>
                    <td>{formatYi(dir?.amount ?? null)}</td>
                    <td>
                      {sameDir === null ? '—' : sameDir ? '同向' : '不同向'}
                    </td>
                  </tr>
                )
              })}
              {activeGroupCodes.length === 0 && (
                <tr>
                  <td colSpan={11}>
                    当前分组暂无标的。请在上方「个股 / ETF 资金流向」中添加标的。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  )

  const overviewDetailSection = (
    <>
      <section className="panel">
        <div className="section-title">
          <h2>市场温度</h2>
          <p>
            每个交易日自动留存一行当日市场位置（上证点位、建议仓位、PE/PB
            中位数、破净家数、三低命中与排雷通过家数），最新记录在最上方，便于对比市场冷热变化。
            数据保存在本地浏览器，最多保留近 240 个交易日。
          </p>
        </div>
        {marketTemperature.length === 0 ? (
          <p className="helper-text">暂无记录，拉取全市场数据后会自动写入当日温度。</p>
        ) : (
          <div className="table-wrap sticky-head">
            <table className="market-temperature-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>上证</th>
                  <th>建议仓位</th>
                  <th>PE 中位</th>
                  <th>PB 中位</th>
                  <th>破净数</th>
                  <th>三低命中</th>
                  <th>排雷通过</th>
                </tr>
              </thead>
              <tbody>
                {marketTemperature.map((record) => (
                  <tr key={record.date}>
                    <td>{record.date}</td>
                    <td>{record.indexLevel?.toFixed(2) ?? '—'}</td>
                    <td>
                      {record.exposurePct !== null ? `${record.exposurePct}%` : '—'}
                    </td>
                    <td>{record.peMedian?.toFixed(2) ?? '—'}</td>
                    <td>{record.pbMedian?.toFixed(2) ?? '—'}</td>
                    <td>{record.belowNetCount}</td>
                    <td>{record.threeLowCount}</td>
                    <td>{record.riskPassedCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="section-title">
          <h2>数据与导出</h2>
          <p>
            全站行情由服务端在每个交易日 15:00（北京时间）统一拉取东方财富财务估值数据，
            并通过腾讯行情补齐一年/三年高低价；结果保存在服务端，所有用户共享。
          </p>
        </div>

        <div className="action-row">
          <button type="button" onClick={exportScoreTable}>
            导出评分表 CSV
          </button>
          <button
            type="button"
            onClick={exportPortfolio}
            disabled={holdingDetails.length === 0}
          >
            导出持仓 CSV
          </button>
          <button type="button" onClick={exportIndustryTable}>
            导出行业汇总 CSV
          </button>
          <button type="button" onClick={handleArchiveCurrent}>
            归档当前结果
          </button>
          <label className="file-button">
            导入股票池 CSV
            <input type="file" accept=".csv" onChange={handleFileImport} />
          </label>
          <button type="button" onClick={handleRestoreDemo} disabled={loading}>
            恢复演示数据
          </button>
        </div>

        {progress && <p className="helper-text">{progress}</p>}
        {marketJob && (
          <p className="helper-text">
            服务端任务：
            {marketJob.status === 'retry_wait' && marketJob.phase === 'market'
              ? '市场快照失败，5 分钟后重试'
              : marketJob.status === 'complete_with_errors' &&
                  marketJob.phase === 'market'
                ? '市场快照多次拉取失败'
                : DAILY_MARKET_STATUS_LABELS[marketJob.status] ??
                  marketJob.status}
            {marketJob.meta
              ? `（K 线 ${marketJob.meta.klineCount}/${marketJob.meta.total}，失败 ${marketJob.failedCount}）`
              : ''}
            {marketJob.lastError ? `；${marketJob.lastError}` : ''}
          </p>
        )}
        <p className="helper-text">{message}</p>
        {warning && <p className="helper-text error">{warning}</p>}

        {dataMeta && (
          <div className="meta-grid">
            <div>
              <span>数据源</span>
              <strong>{dataMeta.name}</strong>
            </div>
            <div>
              <span>交易日</span>
              <strong>{dataMeta.tradeDate}</strong>
            </div>
            <div>
              <span>财务报告期</span>
              <strong>{dataMeta.reportDate}</strong>
            </div>
            <div>
              <span>样本数量</span>
              <strong>{dataMeta.total}</strong>
            </div>
            <div>
              <span>已补 K 线</span>
              <strong>{dataMeta.klineCount}</strong>
            </div>
            <div>
              <span>拉取时间</span>
              <strong>{dataMeta.fetchedAt}</strong>
            </div>
          </div>
        )}

        <p className="helper-text">
          失败项目会由服务端每隔 5 分钟单独补拉，最多重试 3 次；成功数据不会重复请求。当前仍有 {pendingKline}
          只缺少一年或三年低点数据，部分新股或停牌股票可能没有足够历史记录。
        </p>
        <p className="helper-text">
          当前已接入<strong>股息率</strong>、<strong>商誉占净资产</strong>、
          <strong>股权质押比例</strong>与<strong>经营现金流质量</strong>（现金含量 = 经营现金流净额 ÷
          归母净利润）；商誉或质押 ≥ {MAX_GOODWILL_RATIO}% 会硬过滤剔除，经营现金流问题只扣扫雷宝分数。
          股票池导入字段：
          <code>{csvHeaders.join(', ')}</code>
        </p>
      </section>

      <section className="panel">
        <div>
          <div className="section-title">
            <h2>规则配置</h2>
            <p>参数化还原大数模拟器口径，改任意阈值都会立刻重算。</p>
          </div>
          <div className="control-grid">
            <label>
              历史折扣 PB
              <input
                type="number"
                step="0.1"
                value={config.discount}
                min={0}
                max={1}
                onChange={(event) =>
                  handleConfigChange('discount', Number(event.target.value))
                }
              />
            </label>
            <label>
              评分门槛（满分 {MAX_SCORE}）
              <input
                type="number"
                value={config.scoreThreshold}
                min={0}
                max={MAX_SCORE}
                onChange={(event) =>
                  handleConfigChange('scoreThreshold', Number(event.target.value))
                }
              />
            </label>
            <label>
              股息率下限(%)
              <input
                type="number"
                step="0.1"
                value={config.minDividendYield}
                min={0}
                max={10}
                onChange={(event) =>
                  handleConfigChange('minDividendYield', Number(event.target.value))
                }
              />
            </label>
            <label>
              负债率宽容幅度（0.15 = 中位数 ×1.15）
              <input
                type="number"
                step="0.01"
                value={config.debtMedianTolerance}
                min={0}
                max={1}
                onChange={(event) =>
                  handleConfigChange(
                    'debtMedianTolerance',
                    Number(event.target.value),
                  )
                }
              />
            </label>
            <label>
              满配过滤：单行业上限
              <input
                type="number"
                step="0.01"
                value={config.maxIndustryWeight}
                min={0.01}
                max={0.5}
                onChange={(event) =>
                  handleConfigChange('maxIndustryWeight', Number(event.target.value))
                }
              />
            </label>
            <label>
              总权益仓位上限
              <input
                type="number"
                step="0.01"
                value={config.maxEquityExposure}
                min={0.2}
                max={0.67}
                onChange={(event) =>
                  handleConfigChange('maxEquityExposure', Number(event.target.value))
                }
              />
            </label>
            <label>
              K 线回溯天数
              <input
                type="number"
                value={config.klineDays}
                min={20}
                max={1400}
                onChange={(event) =>
                  handleConfigChange('klineDays', Number(event.target.value))
                }
              />
            </label>
            <label>
              最多补 K 线只数
              <input
                type="number"
                value={config.maxKlineCandidates}
                min={50}
                max={5000}
                step={50}
                onChange={(event) =>
                  handleConfigChange(
                    'maxKlineCandidates',
                    Number(event.target.value),
                  )
                }
              />
            </label>
          </div>

          <div className="market-callout">
            <strong>估值区间</strong>
            <p>
              PB 取值范围 [ {pbLo.toFixed(3)}, {pbHi.toFixed(3)} ]，PE 取值范围 [
              {peLo.toFixed(2)}, {peHi.toFixed(2)} ]。区间下沿得满分 100
              分，上沿得 0 分，中间线性递减。
            </p>
          </div>
        </div>
      </section>

      <section className="section-grid">
        {researchHighlights.map((item) => (
          <article key={item.title} className="insight-card">
            <h2>{item.title}</h2>
            <p>{item.detail}</p>
          </article>
        ))}
      </section>
    </>
  )

  const diagnosisSection = (
    <section className="panel">
      <div>
        <div className="section-title">
          <h2>个股诊断</h2>
          <p>输入完整股票代码或名称后自动查询近一年最高价。默认已定位到贵州轮胎。</p>
        </div>
          <div className="control-grid single-column">
            <label>
              股票代码 / 名称
              <input
                value={stockQuery}
                onChange={(event) => setStockQuery(event.target.value)}
                placeholder="例如 000589 或 贵州轮胎"
              />
            </label>
          </div>
          {selectedStock ? (
            <div className="diagnostic-card">
              <div className="diagnostic-head">
                <div>
                  <strong>
                    {selectedStock.name}（{selectedStock.code}）
                  </strong>
                  <p>
                    {selectedStock.sector} / {selectedStock.industry} / 总分 {selectedStock.totalScore.toFixed(1)} / 状态{' '}
                    {selectedStock.eligible ? '通过筛选' : '未通过筛选'}
                  </p>
                </div>
                <span
                  className={
                    selectedStock.eligible ? 'status ok' : 'status muted'
                  }
                >
                  {selectedStock.eligible ? '可入池' : '未入池'}
                </span>
              </div>
              <div className="mini-metrics">
                <span>PB {show(selectedStock.pb)}</span>
                <span>PE {show(selectedStock.pe)}</span>
                <span>现价 {show(selectedStock.price)}</span>
                <span>扫雷宝 {selectedStock.mineScore}</span>
                <span>涨1 {gainView(selectedStock.gain1y, 0)}</span>
                <span>涨3 {gainView(selectedStock.gain3y, 0)}</span>
                <span>
                  近一年最高价{' '}
                  {selectedStock.highPrice1y == null &&
                  queryingHighCode === selectedStock.code
                    ? '查询中…'
                    : show(selectedStock.highPrice1y ?? null)}
                </span>
                <span className={pbFloorClass(selectedStock.pbVsFloorPct)}>
                  距 PB 底{' '}
                  {selectedStock.pbVsFloorPct === null
                    ? '—'
                    : `+${selectedStock.pbVsFloorPct.toFixed(1)}%`}
                </span>
                <span>一年内低点 {show(selectedStock.lowPrice1y)}</span>
                <span>三年内低点 {show(selectedStock.lowPrice3y)}</span>
                <span>归母净利润 {yiView(selectedStock.parentNetProfit)}</span>
                <span>扣非净利润 {yiView(selectedStock.deductedNetProfit)}</span>
              </div>
              {(() => {
                const riskItems = getRiskItems(selectedStock)
                const triggeredCount = riskItems.filter(
                  (r) => r.triggered === true,
                ).length
                return (
                  <div className="risk-panel">
                    <div className="risk-panel-head">
                      <strong>扫雷四项</strong>
                      <span
                        className={
                          triggeredCount > 0
                            ? 'risk-count danger'
                            : 'risk-count ok'
                        }
                      >
                        {triggeredCount > 0
                          ? `${triggeredCount} 项触发，按规则暂时剔除`
                          : '无硬过滤项'}
                      </span>
                    </div>
                    <div className="risk-items">
                      {riskItems.map((item) => (
                        <div
                          key={item.key}
                          className={`risk-item-row ${riskItemClass(item)}`}
                        >
                          <span className="risk-icon" aria-hidden="true">
                            {riskItemIcon(item)}
                          </span>
                          <div className="risk-item-body">
                            <div className="risk-item-label">{item.label}</div>
                            <div className="risk-item-detail">{item.detail}</div>
                          </div>
                          <span className="risk-item-value">
                            {riskItemValue(item)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })()}
              <div className="valuation-panel">
                <div className="valuation-panel-head">
                  <strong>PE / PB 历史走势</strong>
                  <span>季度采样，虚线为历史最低 / 最高</span>
                </div>
                <p className="diag-copy">
                  <strong>PB 怎么看：</strong>
                  PB（市净率）= 股价 ÷ 每股净资产，越低越接近按账面净资产价买入。页面中的「距 PB 底」指当前 PB
                  相对所属细分行业历史最低正 PB 的抬升幅度，越接近 0 越贴近行业底部（越便宜）。下方走势的
                  <strong>历史分位</strong>表示当前 PB 在自身历史中的位置：分位低（≤30%）偏便宜、高（≥70%）偏贵；
                  公司净资产为负或长期亏损时，PB 参考意义有限。
                </p>
                {stockValuation && (
                  <ValuationZoneBanner
                    percentile={stockValuation.pbPercentile}
                    subject="该股"
                  />
                )}
                {stockValuationLoading ? (
                  <p className="helper-text">估值历史加载中…</p>
                ) : stockValuationError ? (
                  <p className="helper-text">{stockValuationError}</p>
                ) : stockValuation ? (
                  <>
                    <div className="valuation-charts">
                      <StockValuationChart
                        label="PE(TTM)"
                        points={stockValuation.points.map((point) => ({
                          date: point.date,
                          value: point.pe,
                        }))}
                        current={stockValuation.current.pe}
                        percentile={stockValuation.pePercentile}
                        range={stockValuation.peRange}
                      />
                      <StockValuationChart
                        label="PB(MRQ)"
                        points={stockValuation.points.map((point) => ({
                          date: point.date,
                          value: point.pb,
                        }))}
                        current={stockValuation.current.pb}
                        percentile={stockValuation.pbPercentile}
                        range={stockValuation.pbRange}
                      />
                    </div>
                    <div className="table-wrap">
                      <table className="valuation-year-table">
                        <thead>
                          <tr>
                            <th>年度末</th>
                            <th>PE(TTM)</th>
                            <th>PB(MRQ)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {stockValuation.yearEnd.map((row) => (
                            <tr key={row.year}>
                              <td>{row.year}</td>
                              <td>{row.pe === null ? '—' : row.pe.toFixed(2)}</td>
                              <td>{row.pb === null ? '—' : row.pb.toFixed(2)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : (
                  <p className="helper-text">暂无估值历史数据。</p>
                )}
              </div>
              <ul className="explain-list">
                {stockDiagnosis.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="helper-text">未找到匹配股票。</p>
          )}
        </div>
      </section>
  )

  const scoreSection = (
    <section className="panel">
      <div className="section-title">
        <h2>大数评分</h2>
        <p>
          按截图补齐名称/代码、行业/细分、持仓、大数分、现价、涨1、涨3、扫雷宝与风险字段。
          这里的“持仓”展示你的实际持仓占比，不再使用系统自动生成的推荐权重。
          资产负债率判定放宽到「行业中位数 ×{' '}
          {(1 + config.debtMedianTolerance).toFixed(2)}」。
        </p>
      </div>

      <div className="action-row">
        <button type="button" onClick={exportScoreTable}>
          导出为 CSV
        </button>
        <div className="scope-tabs" role="tablist" aria-label="股票范围">
          <button
            type="button"
            role="tab"
            aria-selected={scoreScope === 'eligible'}
            className={scoreScope === 'eligible' ? 'scope-tab active' : 'scope-tab'}
            onClick={() => setScoreScope('eligible')}
          >
            三低池
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scoreScope === 'riskPassed'}
            className={scoreScope === 'riskPassed' ? 'scope-tab active' : 'scope-tab'}
            onClick={() => setScoreScope('riskPassed')}
          >
            排雷通过
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scoreScope === 'all'}
            className={scoreScope === 'all' ? 'scope-tab active' : 'scope-tab'}
            onClick={() => setScoreScope('all')}
          >
            全市场
          </button>
        </div>
        <label className="toggle">
          <input
            type="checkbox"
            checked={excludeFinancial}
            onChange={(event) => setExcludeFinancial(event.target.checked)}
          />
          剔除金融（银行/保险/证券）
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            checked={onlyNearPbFloor}
            onChange={(event) => setOnlyNearPbFloor(event.target.checked)}
          />
          只看接近 PB 底（≤{PB_FLOOR_NEAR_PCT}%）
        </label>
        <label className="inline-select">
          <span>三低档位</span>
          <select
            value={tripleLowTier}
            onChange={(event) =>
              setTripleLowTier(event.target.value as TripleLowTier)
            }
          >
            <option value="off">不限</option>
            <option value="loose">{TRIPLE_LOW_PRESETS.loose.label}</option>
            <option value="standard">{TRIPLE_LOW_PRESETS.standard.label}</option>
            <option value="strict">{TRIPLE_LOW_PRESETS.strict.label}</option>
          </select>
        </label>
        <input
          className="score-search"
          value={scoreQuery}
          onChange={(event) => setScoreQuery(event.target.value)}
          placeholder="搜索代码 / 名称 / 行业"
        />
        {scoreQuery && (
          <button
            type="button"
            className="link-button"
            onClick={() => setScoreQuery('')}
          >
            清除
          </button>
        )}
        <span className="helper-text">共 {visibleStocks.length} 条</span>
      </div>

      <div className="table-wrap tall sticky-head sticky-col">
        <table>
          <thead>
            <tr>
              {renderScoreSortHeader('name', '名称/代码')}
              {renderScoreSortHeader('industry', '行业/细分')}
              {renderScoreSortHeader('holding', '持仓')}
              {renderScoreSortHeader('score', '大数分')}
              {renderScoreSortHeader('pb', 'PB')}
              {renderScoreSortHeader('stockPbFloor', '个股PB底')}
              {renderScoreSortHeader('pe', 'PE')}
              {renderScoreSortHeader('price', '现价')}
              {renderScoreSortHeader('gain1y', '涨1')}
              {renderScoreSortHeader('gain3y', '涨3')}
              {renderScoreSortHeader('mine', '扫雷宝')}
              {renderScoreSortHeader('marketCap', '总市值')}
              {renderScoreSortHeader('dividendYield', '股息率')}
              {renderScoreSortHeader('pledgeRatio', '质押率')}
              {renderScoreSortHeader('goodwillRatio', '商誉')}
              {renderScoreSortHeader('debtRatio', '资产负债率')}
              {renderScoreSortHeader('cashRatio', '现金含量')}
              {renderScoreSortHeader('eligible', '状态')}
              <th>排雷</th>
            </tr>
          </thead>
          <tbody>
            {sortedVisibleStocks.slice(0, 300).map((stock) => {
              const hintItems = [
                ...stock.notes,
                ...stock.missingFields.map((field) => `待补：${field}`),
              ]
              const riskItems = getRiskItems(stock)
              const triggeredCount = riskItems.filter(
                (item) => item.triggered === true,
              ).length
              const debtDeviation =
                stock.debtRatio !== null && stock.industryDebtMedian !== null
                  ? stock.debtRatio - stock.industryDebtMedian
                  : null
              const cash = cashFlowRisk(stock.operatingCashFlow, stock.parentNetProfit)
              const cashText = cash.negative
                ? '为负'
                : cash.ratio === null
                  ? '—'
                  : cash.ratio.toFixed(2)

              return (
              <tr key={stock.code}>
                <td>
                  <div>{stock.name}</div>
                  <div className="helper-text">{stock.code}</div>
                </td>
                <td>
                  <div>{stock.sector}</div>
                  <div className="helper-text">{stock.industry}</div>
                </td>
                <td>
                  {holdingWeightByCode.has(stock.code)
                    ? `${((holdingWeightByCode.get(stock.code) ?? 0) * 100).toFixed(0)}%`
                    : '—'}
                </td>
                <td>
                  <div>{show(stock.winProbability, 1)}</div>
                  <div className="helper-text">{stock.totalScore.toFixed(0)}</div>
                </td>
                <td className={pbFloorClass(stock.pbVsFloorPct)} title={pbFloorTitle(stock)}>
                  {show(stock.pb)}
                </td>
                <td>{show(stock.stockPbFloor)}</td>
                <td>{show(stock.pe)}</td>
                <td>{show(stock.price)}</td>
                <td>{gainView(stock.gain1y, 0)}</td>
                <td>{gainView(stock.gain3y, 0)}</td>
                <td>{stock.mineScore}</td>
                <td>{yi(stock.marketCap)}</td>
                <td>{percentView(stock.dividendYield, 1)}</td>
                <td>{percentView(stock.pledgeRatio, 1)}</td>
                <td>{percentView(stock.goodwillRatio, 1)}</td>
                <td>
                  {show(stock.debtRatio, 1)}
                  {debtDeviation !== null && (
                    <span
                      className={
                        stock.debtAboveIndustryMedian === true
                          ? 'debt-dev danger'
                          : 'debt-dev'
                      }
                    >
                      {' '}
                      {debtDeviation >= 0 ? '+' : ''}
                      {debtDeviation.toFixed(0)}
                    </span>
                  )}
                </td>
                <td>
                  <span className={stock.eligible ? 'status ok' : 'status muted'}>
                    {stock.eligible ? '通过' : '未通过'}
                  </span>
                </td>
                <td className={cash.penalty > 0 ? 'cash-ratio danger' : 'cash-ratio'}>
                  {cashText}
                </td>
                <td className="risk-cell">
                  <span
                    className={
                      triggeredCount > 0
                        ? 'risk-status danger'
                        : 'risk-status ok'
                    }
                  >
                    {triggeredCount > 0 ? `${triggeredCount} 项` : '通过'}
                  </span>
                  <div className="risk-dots">
                    {riskItems.map((item) => (
                      <span
                        key={item.key}
                        className={`risk-dot ${riskItemClass(item)}`}
                      >
                        {RISK_DOT_LABELS[item.key]}
                      </span>
                    ))}
                  </div>
                  <div className="risk-popover">
                    <button
                      type="button"
                      className="risk-trigger"
                      aria-label={`查看 ${stock.name} 的风险提示`}
                    >
                      查看
                    </button>
                    <div className="risk-bubble">
                      {hintItems.length > 0 ? (
                        <div className="risk-list">
                          {hintItems.map((item) => (
                            <div key={item} className="risk-item">
                              {item}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="risk-empty">无明显提示</div>
                      )}
                    </div>
                  </div>
                </td>
              </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="helper-text pb-legend">
        <span className="pb-level pb-level-low">PB 绿</span> = 距行业 PB 底 ≤ {PB_FLOOR_NEAR_PCT}%（相对便宜）；
        <span className="pb-level pb-level-mid">PB 黄</span> = 高于底部 {PB_FLOOR_NEAR_PCT}%~{PB_FLOOR_FAR_PCT}%；
        <span className="pb-level pb-level-high">PB 红</span> = 高于底部 ≥ {PB_FLOOR_FAR_PCT}%。
        PB 底取该细分行业内最低的正 PB，悬停单个 PB 可看具体偏离值。
      </p>
    </section>
  )

  const portfolioSection = (
    <section className="panel">
      <div className="section-title">
        <h2>持仓</h2>
        <p>
          持仓由你手动维护，或者通过同花顺/券商导出的 CSV 导入；系统只负责基于当前股票池补齐评分与诊断信息。
        </p>
      </div>
      <div className="meta-grid">
        <div>
          <span>组合 PB</span>
          <strong>{show(holdingWeightedPb)}</strong>
        </div>
        <div>
          <span>组合 PEttm</span>
          <strong>{show(holdingWeightedPe)}</strong>
        </div>
        <div>
          <span>当前仓位</span>
          <strong>{(currentPositionRatio * 100).toFixed(1)}%</strong>
        </div>
        <div>
          <span>持仓市值</span>
          <strong>{currency(estimatedHoldingMarketValue, 0)}</strong>
        </div>
        <div>
          <span>现金</span>
          <strong>{currency(cashBalance, 0)}</strong>
        </div>
        <div>
          <span>总资产</span>
          <strong>{currency(effectiveTotalAsset, 0)}</strong>
        </div>
      </div>
      <p className="helper-text">
        现金与总资产在「持仓汇总 → 账户资金」里手动填写；总资产留空时按“现金 ÷ (1 − 持仓占比合计)”推算。
      </p>
      <div className="action-row">
        <label className="inline-search">
          <span>股票代码</span>
          <input
            value={holdingCodeInput}
            onChange={(event) => setHoldingCodeInput(event.target.value)}
            placeholder="例如 600036"
          />
        </label>
        <label className="inline-search">
          <span>持仓占比(%)</span>
          <input
            value={holdingWeightInput}
            onChange={(event) => setHoldingWeightInput(event.target.value)}
            placeholder="例如 3 或 3%"
          />
        </label>
        <label className="inline-search">
          <span>成本价</span>
          <input
            value={holdingCostInput}
            onChange={(event) => setHoldingCostInput(event.target.value)}
            placeholder="例如 12.36"
          />
        </label>
        <label className="inline-search">
          <span>买入日期</span>
          <input
            value={holdingDateInput}
            onChange={(event) => setHoldingDateInput(event.target.value)}
            placeholder="例如 2024-06-15（选填）"
          />
        </label>
        <button type="button" onClick={handleAddHolding}>
          添加持仓
        </button>
        <label className="file-button">
          导入持仓 CSV
          <input type="file" accept=".csv" onChange={handleHoldingsImport} />
        </label>
        <button
          type="button"
          className="button-secondary"
          onClick={handleClearHoldings}
          disabled={holdingDetails.length === 0}
        >
          清空持仓
        </button>
      </div>
      <p className="helper-text">
        支持直接导入同花顺/通用 CSV。优先识别“持仓占比/仓位/权重”和“成本价/买入价/成交均价”；若缺少占比但存在“市值/持仓市值”，则会按市值自动折算持仓占比。
      </p>
      <p className="helper-text">
        操作建议依据大数投资卖出法则：方案一（一年内上涨 100% 减半）、方案二（按买入时 PB 确定涨幅阈值：2PB→50%、1.5PB→75%、1PB→100%）、方案四（按持有时间：1 年 100%、2 年 130%、3 年 165%…）；补仓提醒需满足浮亏且当前 PB 低于买入估算 PB 且评分仍达标；最新报告期归母净利润为负时提示亏损警告。
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>代码</th>
              <th>名称</th>
              <th>行业</th>
              <th>细分</th>
              <th>三好学生评分</th>
              <th>绝对胜算概率</th>
              <th>持仓占比</th>
              <th>成本价</th>
              <th>现价</th>
              <th>操作建议</th>
              <th>来源</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {holdingDetails.map((item) => {
              const action = computeHoldingAction(item, config.scoreThreshold)
              return (
                <tr key={item.code}>
                  <td>{item.code}</td>
                  <td>{item.name}</td>
                  <td>{item.sector}</td>
                  <td>{item.industry}</td>
                  <td>{item.score > 0 ? item.score.toFixed(1) : '—'}</td>
                  <td>{percentView(item.winProbability, 1)}</td>
                  <td>{item.weightKnown ? `${(item.targetWeight * 100).toFixed(2)}%` : '—'}</td>
                  <td>{show(item.costPrice)}</td>
                  <td>{show(item.price)}</td>
                  <td>
                    <div className="risk-popover action-popover">
                      <span
                        className={actionBadgeClass(action.type)}
                      >
                        {action.label}
                      </span>
                      <div className="risk-bubble action-bubble">
                        {action.detail}
                      </div>
                    </div>
                  </td>
                  <td>{item.sourceLabel}</td>
                  <td>
                    <button
                      type="button"
                      className="risk-trigger"
                      onClick={() => handleDeleteHolding(item.code)}
                    >
                      删除
                    </button>
                  </td>
                </tr>
              )
            })}
            {holdingDetails.length === 0 && (
              <tr>
                <td colSpan={12}>
                  暂无持仓数据。请手动添加，或导入同花顺导出的持仓 CSV。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  )

  const portfolioSummarySection = (
    <section className="panel">
      <div className="section-title">
        <h2>持仓汇总</h2>
        <p>按你的实际持仓聚合行业，方便看仓位分散度和行业权重占用情况。</p>
      </div>
      <div className="two-columns">
        <div>
          <div className="section-title">
            <h2>账户资金</h2>
            <p>手动维护现金余额与总资产，并自动汇总净流入、持仓市值、当前仓位与浮盈亏。</p>
          </div>
          <div className="action-row">
            <label className="inline-search">
              <span>当前现金</span>
              <input
                value={cashBalanceInput}
                onChange={(event) => setCashBalanceInput(event.target.value)}
                placeholder="例如 47068"
              />
            </label>
            <label className="inline-search">
              <span>总资产</span>
              <input
                value={totalAssetsInput}
                onChange={(event) => setTotalAssetsInput(event.target.value)}
                placeholder="留空则按持仓占比推算"
              />
            </label>
            <button type="button" onClick={handleSaveAccountAmounts}>
              保存
            </button>
          </div>
          <div className="meta-grid">
            <div>
              <span>累计净流入</span>
              <strong>{currency(capitalNetFlow, 0)}</strong>
            </div>
            <div>
              <span>现金余额</span>
              <strong>{currency(cashBalance, 0)}</strong>
            </div>
            <div>
              <span>持仓市值</span>
              <strong>{currency(estimatedHoldingMarketValue, 0)}</strong>
            </div>
            <div>
              <span>总资产</span>
              <strong>{currency(effectiveTotalAsset, 0)}</strong>
            </div>
            <div>
              <span>当前仓位</span>
              <strong>{(currentPositionRatio * 100).toFixed(1)}%</strong>
            </div>
            <div>
              <span>推算浮盈亏</span>
              <strong>{currency(estimatedFloatingProfit, 0)}</strong>
            </div>
          </div>
        </div>
        <div>
          <div className="section-title">
            <h2>资金变动</h2>
            <p>记录入金、出金、分红和取现，系统会同步调整现金余额并保留流水。</p>
          </div>
          <div className="control-grid capital-grid">
            <label>
              日期
              <input
                type="date"
                value={capitalDateInput}
                onChange={(event) => setCapitalDateInput(event.target.value)}
              />
            </label>
            <label>
              类型
              <select
                value={capitalTypeInput}
                onChange={(event) =>
                  setCapitalTypeInput(event.target.value as CapitalEventType)
                }
              >
                <option value="入金">入金</option>
                <option value="出金">出金</option>
                <option value="分红">分红</option>
                <option value="取现">取现</option>
              </select>
            </label>
            <label>
              金额
              <input
                value={capitalAmountInput}
                onChange={(event) => setCapitalAmountInput(event.target.value)}
                placeholder="例如 5000"
              />
            </label>
            <label>
              备注
              <input
                value={capitalNoteInput}
                onChange={(event) => setCapitalNoteInput(event.target.value)}
                placeholder="例如 银证转入 / 红利到账"
              />
            </label>
          </div>
          <div className="action-row">
            <button type="button" onClick={handleAddCapitalEvent}>
              记录资金变动
            </button>
          </div>
        </div>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>日期</th>
              <th>类型</th>
              <th>金额</th>
              <th>净影响</th>
              <th>备注</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {capitalEvents.map((item) => (
              <tr key={item.id}>
                <td>{item.date}</td>
                <td>{item.type}</td>
                <td>{currency(item.amount, 2)}</td>
                <td>{signedCapitalAmount(item).toFixed(2)}</td>
                <td>{item.note || '—'}</td>
                <td>
                  <button
                    type="button"
                    className="risk-trigger"
                    onClick={() => handleDeleteCapitalEvent(item.id)}
                  >
                    删除
                  </button>
                </td>
              </tr>
            ))}
            {capitalEvents.length === 0 && (
              <tr>
                <td colSpan={6}>暂无资金流水，先记录一笔入金或分红即可开始。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>行业</th>
              <th>持仓数</th>
              <th>持仓占比</th>
              <th>平均评分</th>
              <th>平均胜算</th>
              <th>股票代码</th>
            </tr>
          </thead>
          <tbody>
            {portfolioSummaries.map((item) => (
              <tr key={item.industry}>
                <td>{item.industry}</td>
                <td>{item.holdingCount}</td>
                <td>{(item.targetWeight * 100).toFixed(2)}%</td>
                <td>{item.avgScore.toFixed(1)}</td>
                <td>{percentView(item.avgWinProbability, 1)}</td>
                <td>{item.codes.join(', ')}</td>
              </tr>
            ))}
            {portfolioSummaries.length === 0 && (
              <tr>
                <td colSpan={6}>暂无持仓汇总数据，请先录入你的持仓。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  )

  const industriesSection = (
    <section className="panel">
      <div className="section-title">
        <h2>细分行业</h2>
        <p>对截图里的行业汇总能力做了完整接入，核心看 PB 底、PB 涨幅、PE、总市值与净资产。</p>
      </div>
      <div className="action-row">
        <label className="inline-search">
          <span>搜索行业</span>
          <input
            value={industryQuery}
            onChange={(event) => setIndustryQuery(event.target.value)}
            placeholder="例如 银行 / 汽车零部件"
          />
        </label>
        <button type="button" onClick={exportIndustryTable}>
          导出行业汇总 CSV
        </button>
      </div>
      <div className="table-wrap tall">
        <table>
          <thead>
            <tr>
              <th>细分</th>
              <th>资产负债率</th>
              <th>PB涨幅</th>
              <th>PB底</th>
              <th>PB</th>
              <th>↑PE</th>
              <th>总市值(亿)</th>
              <th>净资产(亿)</th>
              <th>通过数</th>
              <th>行业高分股</th>
            </tr>
          </thead>
          <tbody>
            {visibleIndustries.map((item) => (
              <tr key={item.industry}>
                <td>{item.industry}</td>
                <td>{percentView(item.avgDebtRatio, 0)}</td>
                <td>{percentView(item.pbGain, 1)}</td>
                <td>{show(item.pbFloor)}</td>
                <td>{show(item.pb)}</td>
                <td>{show(item.pe)}</td>
                <td>{yi(item.marketCap, 0)}</td>
                <td>{yi(item.netAsset, 0)}</td>
                <td>
                  {item.eligibleCount} / {item.stockCount}
                </td>
                <td>
                  {item.bestStockName ?? '—'}
                  {item.bestStockCode ? ` (${item.bestStockCode})` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )

  const cycleSection = (
    <section className="panel">
      <div className="section-title">
        <h2>周期行业</h2>
        <p>
          先按预置的经典周期行业清单命中，再用行业 PB 月度序列的振幅与波动强度补足评分；
          右侧（下方）曲线为该行业 2018 年至今的市值加权 PB（虚线为中位数），
          并标注历史高低点与当前所处分位。
        </p>
      </div>

      <div className="action-row">
        <label className="inline-search">
          <span>搜索行业</span>
          <input
            value={cycleQuery}
            onChange={(event) => {
              setCycleQuery(event.target.value)
              setCycleSelectValue('')
            }}
            placeholder="例如 有色 / 水泥 / 生猪"
          />
        </label>
        <label className="inline-search">
          <span>或从行业列表选择</span>
          <select
            value={cycleSelectValue}
            onChange={(event) => {
              const industry = event.target.value
              setCycleSelectValue(industry)
              setCycleQuery(industry)
              if (industry) setSelectedCycleIndustry(industry)
            }}
          >
            <option value="">选择周期行业</option>
            {industryCycle === null ? (
              <option value="__status__" disabled>
                {industryCycleLoading
                  ? '行业列表加载中…'
                  : industryCycleError
                    ? '行业数据暂不可用'
                    : '暂无行业数据'}
              </option>
            ) : cycleIndustryOptions.length > 0 ? (
              cycleIndustryOptions.map((row) => (
                <option key={row.industry} value={row.industry}>
                  {row.industry}（{row.group ?? '非预置'} · {row.score.total.toFixed(0)}分）
                </option>
              ))
            ) : (
              <option value="__empty__" disabled>
                当前筛选条件下暂无行业
              </option>
            )}
          </select>
        </label>
        <label className="inline-search">
          <span>最低周期评分</span>
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={3}
            value={cycleMinScoreInput}
            onChange={(event) => {
              const digits = event.target.value.replace(/\D/g, '').slice(0, 3)
              const normalized = digits.replace(/^0+(?=\d)/, '')
              const next = normalized === '' ? 0 : Number(normalized)
              const clamped = Math.min(100, next)
              setCycleMinScoreInput(normalized === '' ? '' : String(clamped))
              setCycleMinScore(clamped)
            }}
          />
        </label>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cycleOnlyCyclical}
            onChange={(event) => setCycleOnlyCyclical(event.target.checked)}
          />
          <span>只看命中预置清单的行业</span>
        </label>
      </div>

      {industryCycle === null ? (
        <div className="cycle-load-status" role={industryCycleError ? 'alert' : 'status'}>
          <p className={industryCycleError ? 'helper-text error' : 'helper-text'}>
            {industryCycleLoading
              ? '正在从服务端获取行业 PB 历史序列（数据源覆盖 2018 年至今）。首次生成缓存约需 2–3 分钟。'
              : industryCycleError}
          </p>
          {industryCycleError && (
            <button
              type="button"
              className="button-secondary"
              onClick={() => setIndustryCycleFetchAttempt((attempt) => attempt + 1)}
            >
              重试加载
            </button>
          )}
        </div>
      ) : (
        <>
          {selectedCycleRow && (
            <div className="cycle-detail">
              <div className="metric-grid cycle-metric-grid">
                <article className="metric-card">
                  <span>当前 PB</span>
                  <strong>{show(selectedCycleRow.stats.current)}</strong>
                </article>
                <article className="metric-card">
                  <span>历史最低 PB（{formatMonth(selectedCycleRow.stats.minDate)}）</span>
                  <strong>{show(selectedCycleRow.stats.min)}</strong>
                </article>
                <article className="metric-card">
                  <span>当前历史分位</span>
                  <strong>{percentView(selectedCycleRow.stats.percentile, 0)}</strong>
                </article>
                <article className="metric-card">
                  <span>周期性评分 / 归类</span>
                  <strong>
                    {selectedCycleRow.score.total.toFixed(0)}
                    <small className="cycle-level"> {selectedCycleRow.score.level}</small>
                  </strong>
                </article>
              </div>
              <ValuationZoneBanner
                percentile={selectedCycleRow.stats.percentile}
                subject="该行业"
              />
              <IndustryCycleChart
                industry={selectedCycleRow.industry}
                dates={industryCycle.dates}
                series={industryCycle.series[selectedCycleRow.industry]}
                stats={selectedCycleRow.stats}
              />
            </div>
          )}

          {cycleRows.length === 0 ? (
            <p className="helper-text">
              没有符合条件的行业，可尝试降低周期评分门槛或关闭「只看命中预置清单的行业」。
            </p>
          ) : (
            <div className="table-wrap tall">
              <table>
                <thead>
                  <tr>
                    <th>细分行业</th>
                    <th>周期归类</th>
                    {renderCycleSortHeader('score', '周期评分')}
                    {renderCycleSortHeader('current', '当前PB')}
                    {renderCycleSortHeader('floor', '历史最低PB')}
                    {renderCycleSortHeader('percentile', '当前分位')}
                    {renderCycleSortHeader('amplitude', '振幅(倍)')}
                    {renderCycleSortHeader('trend1y', '近一年')}
                  </tr>
                </thead>
                <tbody>
                  {cycleRows.map((row) => (
                    <tr
                      key={row.industry}
                      className={
                        selectedCycleRow?.industry === row.industry
                          ? 'cycle-row active'
                          : 'cycle-row'
                      }
                      onClick={() => setSelectedCycleIndustry(row.industry)}
                    >
                      <td>{row.industry}</td>
                      <td>
                        {row.group ?? '—'}
                        <span
                          className={
                            row.score.total >= CYCLICAL_STRONG_THRESHOLD
                              ? 'cycle-badge strong'
                              : 'cycle-badge'
                          }
                        >
                          {row.score.level}
                        </span>
                      </td>
                      <td>{row.score.total.toFixed(1)}</td>
                      <td>{show(row.stats.current)}</td>
                      <td>
                        {show(row.stats.min)}
                        <span className="helper-text">
                          {' '}
                          {formatMonth(row.stats.minDate)}
                        </span>
                      </td>
                      <td>{percentView(row.stats.percentile, 0)}</td>
                      <td>{fixed(row.stats.amplitude === null ? null : 1 + row.stats.amplitude, 2)}</td>
                      <td>
                        {row.stats.trend1y === null
                          ? '—'
                          : `${row.stats.trend1y >= 0 ? '+' : ''}${row.stats.trend1y.toFixed(1)}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )

  const valuationSection = (
    <section className="panel">
      {marketValuation === null ? (
        <div
          className="cycle-load-status"
          role={marketValuationError ? 'alert' : 'status'}
        >
          <div className="section-title">
            <h2>市场估值</h2>
            <p>
              以沪深全 A 个股按月聚合出市场 PB 曲线。一句话读懂：市场 PB 越低代表整体相对账面净资产越
              「便宜」，越高越「贵」；重点看历史分位，分位低适合逢低多投，分位高则应控制仓位、别追高。
              可拖动下方滑块或使用快捷区间查看任意时段。
            </p>
          </div>
          <p className={marketValuationError ? 'helper-text error' : 'helper-text'}>
            {marketValuationError
              ? marketValuationError
              : marketValuationLoading
                ? marketValuationProgress && marketValuationProgress.total > 0
                  ? `正在从数据源生成市场 PB 历史序列（${marketValuationProgress.done}/${marketValuationProgress.total} 个月）…`
                  : '正在从服务端获取市场 PB 历史序列，首次生成需拉取历史月度数据，请稍候…'
                : '准备加载市场 PB 历史序列…'}
          </p>
          {!marketValuationError && (
            <div className="mv-progress" aria-hidden="true">
              <div
                className="mv-progress-bar"
                style={{
                  width:
                    marketValuationProgress && marketValuationProgress.total > 0
                      ? `${Math.round(
                          (marketValuationProgress.done / marketValuationProgress.total) * 100,
                        )}%`
                      : '12%',
                }}
              />
            </div>
          )}
          {marketValuationError && (
            <button
              type="button"
              className="button-secondary"
              onClick={() => {
                marketValuationRetryRef.current = true
                setMarketValuationFetchAttempt((attempt) => attempt + 1)
              }}
            >
              重试加载
            </button>
          )}
        </div>
      ) : (
        <MarketValuationSection data={marketValuation} />
      )}
    </section>
  )

  const archivesSection = (
    <section className="panel">
      <div className="section-title">
        <h2>归档</h2>
        <p>保留最近 6 份本地快照，可随时回放当时的股票池、参数与市场快照。</p>
      </div>
      <div className="archive-list">
        {snapshots.map((snapshot) => (
          <article key={snapshot.id} className="archive-card">
            <div>
              <strong>{snapshot.label}</strong>
              <p>{snapshot.createdAt}</p>
              <p>
                {snapshot.dataMeta?.name ?? '本地数据'} / {snapshot.stocks.length} 只股票
              </p>
            </div>
            <div className="action-row">
              <button type="button" onClick={() => handleRestoreSnapshot(snapshot)}>
                恢复
              </button>
              <button
                type="button"
                className="button-secondary"
                onClick={() => handleDeleteSnapshot(snapshot.id)}
              >
                删除
              </button>
            </div>
          </article>
        ))}
        {snapshots.length === 0 && <p className="helper-text">暂无归档，先拉最新数据后点击“归档当前结果”。</p>}
      </div>
    </section>
  )

  const aiSection = (
    <section className="panel">
      <div className="section-title">
        <h2>AI</h2>
        <p>这里先集成基于当前数据实时生成的策略摘要，后续可以再接外部模型。</p>
      </div>
      <div className="ai-grid">
        {aiHighlights.map((line) => (
          <article key={line} className="insight-card">
            <p>{line}</p>
          </article>
        ))}
      </div>
    </section>
  )

  return (
    <div className={sidebarVisible ? 'workspace-shell' : 'workspace-shell sidebar-collapsed'}>
      <aside className={sidebarVisible ? 'sidebar' : 'sidebar hidden'}>
        <div className="sidebar-header">
          <strong>大数工作台</strong>
          <p>研究模式</p>
        </div>
        <nav className="nav-list">
          {visibleNavItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className={item.key === activeView ? 'nav-item active' : 'nav-item'}
              onClick={() => setActiveView(item.key)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <p>当前数据：{dataMeta ? `${dataMeta.total} 只` : '演示数据'}</p>
          <p>未补 K 线：{pendingKline} 只</p>
          <UserMenu />
        </div>
      </aside>

      <main className="workspace-main">
        <div className="sidebar-toggle-bar">
          <button
            type="button"
            className="sidebar-toggle"
            onClick={() => setSidebarVisible((current) => !current)}
          >
            {sidebarVisible ? '隐藏菜单' : '显示菜单'}
          </button>
        </div>

        {activeView === 'overview' && (
          <>
            {overviewSection}
            {overviewDetailSection}
          </>
        )}
        {activeView === 'realtime' && realtimeSection}
        {activeView === 'scores' && scoreSection}
        {activeView === 'diagnosis' && diagnosisSection}
        {activeView === 'portfolio' && portfolioSection}
        {activeView === 'portfolioSummary' && portfolioSummarySection}
        {activeView === 'industries' && industriesSection}
        {activeView === 'cycle' && cycleSection}
        {activeView === 'valuation' && valuationSection}
        {activeView === 'bullbear' && <BullBearSection />}
        {activeView === 'archives' && archivesSection}
        {activeView === 'ai' && aiSection}

        <footer className="footer-note">
          评分算法还原自「大数模拟器」公开前端产物，方法源头为《大数投资》公开信息；
          行情与财务数据来自东方财富与腾讯公开接口。仅作研究与工具演示，不构成投资建议。
        </footer>
      </main>

      {alertToasts.length > 0 && (
        <div className="alert-toast-stack" aria-live="polite">
          {alertToasts.map((toast) => (
            <div key={toast.id} className="alert-toast" role="alert">
              <strong>{toast.title}</strong>
              <p>{toast.body}</p>
              <button
                type="button"
                className="alert-toast-close"
                onClick={() => dismissAlertToast(toast.id)}
                aria-label="关闭提醒"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default App
