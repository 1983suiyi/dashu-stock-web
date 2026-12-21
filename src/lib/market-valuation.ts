import type { MarketValuationResponse } from '../types'

/**
 * 拉取全市场 PB 月度序列。
 * @param retry 上次构建失败后传 true，服务端会重新触发构建
 */
export const fetchMarketValuation = async (
  retry = false,
): Promise<MarketValuationResponse> => {
  const response = await fetch(`/api/market-valuation${retry ? '?retry=1' : ''}`)
  if (!response.ok) {
    throw new Error(`市场估值接口返回 HTTP ${response.status}`)
  }
  return (await response.json()) as MarketValuationResponse
}

/**
 * 线性插值分位数（与后端 pb-floor.mjs 的 percentile 口径一致）。
 * @param sortedValues 已升序排列的数值
 * @param p 分位点，0~1
 */
export const percentileOf = (sortedValues: number[], p: number): number | null => {
  if (sortedValues.length === 0) return null
  const idx = (sortedValues.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (idx - lo)
}

/** 选定样本区间内的统计指标 */
export type ValuationStats = {
  /** 区间内有效样本数 */
  months: number
  /** 区间内最新一个 PB 值 */
  latest: number | null
  /** 最新值对应的日期 */
  latestDate: string | null
  /** 区间起始 / 结束日期 */
  fromDate: string | null
  toDate: string | null
  /** 区间中位数 / 30% 分位 / 70% 分位（参考线） */
  median: number | null
  p30: number | null
  p70: number | null
  min: number | null
  max: number | null
  mean: number | null
  /** 振幅：最高 / 最低 - 1 */
  amplitude: number | null
  /** 区间首尾涨跌幅（%） */
  changePct: number | null
  /** 最新值相对区间中位数的高低（%） */
  relativeToMedian: number | null
}

const EMPTY_STATS: ValuationStats = {
  months: 0,
  latest: null,
  latestDate: null,
  fromDate: null,
  toDate: null,
  median: null,
  p30: null,
  p70: null,
  min: null,
  max: null,
  mean: null,
  amplitude: null,
  changePct: null,
  relativeToMedian: null,
}

/**
 * 计算某样本区间 [startIndex, endIndex] 的 PB 统计指标。
 * @param dates 与 values 逐项对齐的日期序列
 * @param values PB 序列（允许 null）
 */
export const computeValuationStats = (
  dates: string[],
  values: (number | null)[],
  startIndex: number,
  endIndex: number,
): ValuationStats => {
  const length = values.length
  if (length === 0) return EMPTY_STATS

  const from = Math.min(Math.max(0, startIndex), length - 1)
  const to = Math.max(Math.min(length - 1, endIndex), from)

  const inRange: number[] = []
  let first: number | null = null
  let last: number | null = null
  let latestDate: string | null = null
  let fromDate: string | null = null
  let toDate: string | null = null

  for (let i = from; i <= to; i += 1) {
    const value = values[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    inRange.push(value)
    if (first === null) {
      first = value
      fromDate = dates[i] ?? null
    }
    last = value
    latestDate = dates[i] ?? null
    toDate = dates[i] ?? null
  }

  if (inRange.length === 0) return EMPTY_STATS

  const sorted = [...inRange].sort((a, b) => a - b)
  const min = sorted[0]
  const max = sorted[sorted.length - 1]
  const mean = inRange.reduce((sum, v) => sum + v, 0) / inRange.length
  const median = percentileOf(sorted, 0.5)

  return {
    months: inRange.length,
    latest: last,
    latestDate,
    fromDate,
    toDate,
    median,
    p30: percentileOf(sorted, 0.3),
    p70: percentileOf(sorted, 0.7),
    min,
    max,
    mean,
    amplitude: min > 0 ? max / min - 1 : null,
    changePct: first !== null && first > 0 && last !== null ? (last / first - 1) * 100 : null,
    relativeToMedian:
      median !== null && median > 0 && last !== null ? (last / median - 1) * 100 : null,
  }
}

/** 把 YYYY-MM-DD 向前（years 为正）或向后偏移若干年 */
export const shiftDateYears = (date: string, years: number): string => {
  const [y, m, d] = date.split('-').map(Number)
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return date
  const target = new Date(Date.UTC(y - years, m - 1, d))
  return target.toISOString().slice(0, 10)
}

/** 依年份窗口求样本区间起点下标（找不到则返回 0） */
export const findStartIndexByYears = (dates: string[], years: number): number => {
  if (dates.length === 0) return 0
  const threshold = shiftDateYears(dates[dates.length - 1], years)
  const index = dates.findIndex((date) => date >= threshold)
  return index < 0 ? 0 : index
}
