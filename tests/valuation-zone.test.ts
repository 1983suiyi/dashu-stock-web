import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyValuationZone,
  describeValuationZone,
  VALUATION_HIGH_MIN,
  VALUATION_LOW_MAX,
} from '../src/lib/valuation-zone.ts'

test('分位阈值边界：≤30 低位、≥70 高位、其余中位', () => {
  assert.equal(VALUATION_LOW_MAX, 30)
  assert.equal(VALUATION_HIGH_MIN, 70)

  assert.equal(classifyValuationZone(0), 'low')
  assert.equal(classifyValuationZone(30), 'low')
  assert.equal(classifyValuationZone(30.01), 'mid')
  assert.equal(classifyValuationZone(69.99), 'mid')
  assert.equal(classifyValuationZone(70), 'high')
  assert.equal(classifyValuationZone(100), 'high')
})

test('缺失或非法分位一律判为 unknown', () => {
  assert.equal(classifyValuationZone(null), 'unknown')
  assert.equal(classifyValuationZone(undefined), 'unknown')
  assert.equal(classifyValuationZone(Number.NaN), 'unknown')
  assert.equal(classifyValuationZone(Number.POSITIVE_INFINITY), 'unknown')
})

test('低位文案包含对象名、分位与布局建议', () => {
  const { title, hint } = describeValuationZone('low', '全市场', 18.4)
  assert.equal(title, 'PB 进入历史低位区')
  assert.match(hint, /全市场/)
  assert.match(hint, /18\.4%/)
  assert.match(hint, /30%/)
})

test('高位文案包含对象名、分位与风险提示', () => {
  const { title, hint } = describeValuationZone('high', '该股', 82)
  assert.equal(title, 'PB 进入历史高位区')
  assert.match(hint, /该股/)
  assert.match(hint, /82\.0%/)
  assert.match(hint, /70%/)
})

test('中位文案标出区间范围', () => {
  const { title, hint } = describeValuationZone('mid', '该行业', 50)
  assert.equal(title, 'PB 位于历史中位区')
  assert.match(hint, /30%~70%/)
})

test('unknown 文案不展示分位数值', () => {
  const { title, hint } = describeValuationZone('unknown', '全市场', null)
  assert.equal(title, 'PB 分位数据不足')
  assert.doesNotMatch(hint, /\d+\.\d%/)
})
