import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeValuationStats,
  findStartIndexByYears,
  percentileOf,
  shiftDateYears,
} from '../src/lib/market-valuation.ts'

test('percentileOf 处理空数组、边界与线性插值', () => {
  assert.equal(percentileOf([], 0.5), null)
  assert.equal(percentileOf([3], 0), 3)
  assert.equal(percentileOf([3], 1), 3)
  assert.equal(percentileOf([1, 2, 3, 4], 0), 1)
  assert.equal(percentileOf([1, 2, 3, 4], 1), 4)
  // idx = (4-1)*0.5 = 1.5 → 在 2 与 3 之间插值
  assert.equal(percentileOf([1, 2, 3, 4], 0.5), 2.5)
  // idx = (4-1)*0.3 = 0.9 → 在 1 与 2 之间插值
  assert.ok(Math.abs(percentileOf([1, 2, 3, 4], 0.3) - 1.9) < 1e-12)
})

test('computeValuationStats 按区间裁剪并计算核心指标', () => {
  const dates = ['2020-01-01', '2020-02-01', '2020-03-01', '2020-04-01', '2020-05-01']
  const values = [1, 2, 3, 4, 5]
  const stats = computeValuationStats(dates, values, 1, 3)

  assert.equal(stats.months, 3)
  assert.equal(stats.latest, 4)
  assert.equal(stats.latestDate, '2020-04-01')
  assert.equal(stats.fromDate, '2020-02-01')
  assert.equal(stats.toDate, '2020-04-01')
  assert.equal(stats.min, 2)
  assert.equal(stats.max, 4)
  assert.equal(stats.mean, 3)
  assert.equal(stats.median, 3)
  // 振幅 = 4/2 - 1
  assert.equal(stats.amplitude, 1)
  // 涨跌幅 = (4/2 - 1) * 100
  assert.equal(stats.changePct, 100)
  // 相对中位数 = (4/3 - 1) * 100
  assert.ok(stats.relativeToMedian !== null && Math.abs(stats.relativeToMedian - 100 / 3) < 1e-9)
})

test('computeValuationStats 跳过空值并兼容全部为空', () => {
  const dates = ['a', 'b', 'c']
  const withNull = computeValuationStats(dates, [1, null, 3], 0, 2)
  assert.equal(withNull.months, 2)
  assert.equal(withNull.latest, 3)
  assert.equal(withNull.fromDate, 'a')

  const allNull = computeValuationStats(dates, [null, null, null], 0, 2)
  assert.equal(allNull.months, 0)
  assert.equal(allNull.latest, null)
  assert.equal(allNull.median, null)

  assert.equal(computeValuationStats([], [], 0, 0).months, 0)
})

test('computeValuationStats 收敛越界与倒置区间', () => {
  const dates = ['a', 'b', 'c']
  const values = [1, 2, 3]

  const clamped = computeValuationStats(dates, values, -5, 99)
  assert.equal(clamped.months, 3)
  assert.equal(clamped.min, 1)
  assert.equal(clamped.max, 3)

  // start > end 时收敛到单点（startIndex）
  const inverted = computeValuationStats(dates, values, 2, 0)
  assert.equal(inverted.months, 1)
  assert.equal(inverted.latest, 3)
})

test('shiftDateYears 按年偏移并保留非法输入', () => {
  assert.equal(shiftDateYears('2026-11-20', 10), '2016-11-20')
  assert.equal(shiftDateYears('2026-11-20', 0), '2026-11-20')
  assert.equal(shiftDateYears('2026-11-20', 1), '2025-11-20')
  assert.equal(shiftDateYears('bad', 3), 'bad')
})

test('findStartIndexByYears 依末端日期回推起点并兜底为 0', () => {
  const dates = ['2014-01-02', '2016-11-20', '2020-01-02', '2026-11-20']
  // 末端 2026-11-20 回推 10 年 → 2016-11-20，命中下标 1
  assert.equal(findStartIndexByYears(dates, 10), 1)
  assert.equal(findStartIndexByYears(dates, 100), 0)
  assert.equal(findStartIndexByYears([], 10), 0)
})
