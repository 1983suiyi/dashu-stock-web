import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyCapitalDirection,
  clvOf,
  filterStockSuggestions,
  windowPressure,
} from '../server/capital-flow.mjs'

test('CLV maps close-at-high, close-at-low and midpoint to expected pressure', () => {
  assert.equal(clvOf({ c: 10, h: 10, l: 8 }), 1)
  assert.equal(clvOf({ c: 8, h: 10, l: 8 }), -1)
  assert.equal(clvOf({ c: 9, h: 10, l: 8 }), 0)
  assert.equal(clvOf({ c: 9, h: 9, l: 9 }), 0)
})

test('window pressure is turnover-weighted and returns null with no turnover', () => {
  const weighted = windowPressure([
    { c: 10, h: 10, l: 8, a: 2 },
    { c: 8, h: 10, l: 8, a: 1 },
  ])
  assert.equal(weighted.amount, 3)
  assert.ok(Math.abs(weighted.norm - 1 / 3) < 1e-12)
  assert.deepEqual(windowPressure([{ c: 9, h: 10, l: 8, a: 0 }]), {
    norm: null,
    amount: 0,
  })
})

test('capital direction applies strict thresholds and handles missing values', () => {
  assert.equal(classifyCapitalDirection(0.051), 'inflow')
  assert.equal(classifyCapitalDirection(-0.051), 'outflow')
  assert.equal(classifyCapitalDirection(0.05), 'flat')
  assert.equal(classifyCapitalDirection(-0.05), 'flat')
  assert.equal(classifyCapitalDirection(0), 'flat')
  assert.equal(classifyCapitalDirection(null), 'unknown')
})

test('stock search keeps valid A-share, fund and Classify 23 suggestions only', () => {
  const results = filterStockSuggestions([
    { Classify: '23', Code: '688347', Name: '华虹宏力', QuoteID: '1.688347' },
    { Classify: 'AStock', Code: '600000', Name: '浦发银行', QuoteID: '1.600000' },
    { Classify: 'Fund', Code: '159915', Name: '创业板 ETF', QuoteID: '0.159915' },
    { Classify: '23', Code: '01347', Name: '华虹半导体', QuoteID: '116.01347' },
    { Classify: 'HK', Code: '01347', Name: '华虹半导体', QuoteID: '116.01347' },
    { Classify: '23', Code: '688348', Name: '非沪深行情', QuoteID: '116.688348' },
    { Classify: 'AStock', Code: 'bad', Name: '错误代码', QuoteID: '1.bad' },
    { Classify: 'Other', Code: '600001', Name: '不支持类型', QuoteID: '1.600001' },
    { Classify: '23', Code: '688347', Name: '重复项', QuoteID: '1.688347' },
  ])

  assert.deepEqual(results, [
    { code: '688347', name: '华虹宏力', category: 'A股' },
    { code: '600000', name: '浦发银行', category: 'A股' },
    { code: '159915', name: '创业板 ETF', category: 'ETF/基金' },
  ])
})
