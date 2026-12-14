import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyCapitalDirection,
  clvOf,
  filterStockSuggestions,
  isTargetCode,
  normalizeTargetCode,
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
  assert.ok(Math.abs(weighted.inflowStrength - 2 / 3) < 1e-12)
  assert.ok(Math.abs(weighted.outflowStrength - 1 / 3) < 1e-12)
  assert.deepEqual(windowPressure([{ c: 9, h: 10, l: 8, a: 0 }]), {
    norm: null,
    inflowStrength: null,
    outflowStrength: null,
    amount: 0,
  })
})

test('inflow and outflow pressure can both be nonzero and reconcile to net strength', () => {
  const result = windowPressure([
    { c: 9, h: 10, l: 0, a: 100 },
    { c: 4, h: 10, l: 0, a: 100 },
  ])

  assert.equal(result.inflowStrength, 0.4)
  assert.equal(result.outflowStrength, 0.1)
  assert.ok(
    Math.abs(result.norm - (result.inflowStrength - result.outflowStrength)) <
      1e-12,
  )
})

test('capital direction applies strict thresholds and handles missing values', () => {
  assert.equal(classifyCapitalDirection(0.051), 'inflow')
  assert.equal(classifyCapitalDirection(-0.051), 'outflow')
  assert.equal(classifyCapitalDirection(0.05), 'flat')
  assert.equal(classifyCapitalDirection(-0.05), 'flat')
  assert.equal(classifyCapitalDirection(0), 'flat')
  assert.equal(classifyCapitalDirection(null), 'unknown')
})

test('stock search keeps valid A-share, fund, Classify 23 and sector suggestions only', () => {
  const results = filterStockSuggestions([
    { Classify: 'BK', Code: 'BK0475', Name: '银行Ⅱ', QuoteID: '90.BK0475' },
    { Classify: 'BK', Code: 'BK0475', Name: '错误板块', QuoteID: '1.BK0475' },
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
    { code: 'BK0475', name: '银行Ⅱ', category: '板块' },
    { code: '688347', name: '华虹宏力', category: 'A股' },
    { code: '600000', name: '浦发银行', category: 'A股' },
    { code: '159915', name: '创业板 ETF', category: 'ETF/基金' },
  ])
})

test('target code accepts 6-digit stocks and BKxxxx sector codes only', () => {
  assert.equal(isTargetCode('600036'), true)
  assert.equal(isTargetCode('BK0475'), true)
  assert.equal(isTargetCode('bk0475'), true)
  assert.equal(isTargetCode('BK12345'), false)
  assert.equal(isTargetCode('6000'), false)
  assert.equal(isTargetCode(''), false)

  assert.equal(normalizeTargetCode('600036'), '600036')
  assert.equal(normalizeTargetCode('sz600036'), '600036')
  assert.equal(normalizeTargetCode('bk0475'), 'BK0475')
  assert.equal(normalizeTargetCode(' BK1283 '), 'BK1283')
  assert.equal(normalizeTargetCode('bad'), '')
  assert.equal(normalizeTargetCode('BK12345'), '')
})
