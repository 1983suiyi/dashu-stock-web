import assert from 'node:assert/strict'
import test from 'node:test'
import { aggregateMarketPb } from '../server/market-valuation.mjs'

test('aggregateMarketPb 按市值加权计算 PB 并给出个股中位数', () => {
  // 净资产 = 总市值 / PB
  // row1: 净资产 = 200 / 2 = 100；row2: 净资产 = 100 / 5 = 20
  // 加权 PB = (200 + 100) / (100 + 20) = 2.5；中位数 = (2 + 5) / 2 = 3.5
  const result = aggregateMarketPb([
    { PB_MRQ: 2, TOTAL_MARKET_CAP: 200 },
    { PB_MRQ: 5, TOTAL_MARKET_CAP: 100 },
  ])

  assert.equal(result.weighted, 2.5)
  assert.equal(result.median, 3.5)
  assert.equal(result.count, 2)
})

test('aggregateMarketPb 过滤非法样本（PB/cap 非正或非数值）', () => {
  const result = aggregateMarketPb([
    { PB_MRQ: 4, TOTAL_MARKET_CAP: 400 },
    { PB_MRQ: 0, TOTAL_MARKET_CAP: 400 },
    { PB_MRQ: -3, TOTAL_MARKET_CAP: 400 },
    { PB_MRQ: 'abc', TOTAL_MARKET_CAP: 400 },
    { PB_MRQ: 4, TOTAL_MARKET_CAP: 0 },
    { PB_MRQ: 4, TOTAL_MARKET_CAP: -10 },
    { PB_MRQ: 4, TOTAL_MARKET_CAP: null },
    { PB_MRQ: null, TOTAL_MARKET_CAP: 400 },
  ])

  // 仅第一条有效
  assert.equal(result.count, 1)
  assert.equal(result.weighted, 4)
  assert.equal(result.median, 4)
})

test('aggregateMarketPb 处理空输入与全非法输入', () => {
  assert.deepEqual(aggregateMarketPb([]), { weighted: null, median: null, count: 0 })
  assert.deepEqual(aggregateMarketPb(null), { weighted: null, median: null, count: 0 })
  assert.deepEqual(aggregateMarketPb([{ PB_MRQ: 0, TOTAL_MARKET_CAP: 0 }]), {
    weighted: null,
    median: null,
    count: 0,
  })
})

test('aggregateMarketPb 对奇数个样本的中位数与三位小数取整', () => {
  const result = aggregateMarketPb([
    { PB_MRQ: 1, TOTAL_MARKET_CAP: 10 },
    { PB_MRQ: 2, TOTAL_MARKET_CAP: 10 },
    { PB_MRQ: 10, TOTAL_MARKET_CAP: 10 },
  ])

  // 中位数为 2；加权 PB = 30 / (10/1 + 10/2 + 10/10) = 30 / 16 = 1.875
  assert.equal(result.median, 2)
  assert.equal(result.weighted, 1.875)
  assert.equal(result.count, 3)
})
