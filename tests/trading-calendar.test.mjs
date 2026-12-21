import assert from 'node:assert/strict'
import test from 'node:test'
import {
  chinaDate,
  chinaMinuteOfDay,
  isCloseCaptureWindow,
  isTradingDate,
  isTradingHours,
  nextTradingDate,
  snapshotExpiresAt,
} from '../server/trading-calendar.mjs'

test('calendar uses China local time and recognizes holidays and weekends', () => {
  const beforeClose = new Date('2026-11-30T06:59:00.000Z')
  const close = new Date('2026-11-30T07:00:00.000Z')
  const recoveryWindowEnd = new Date('2026-11-30T07:15:00.000Z')
  const lunchBreak = new Date('2026-11-30T03:45:00.000Z')
  const beforeAuction = new Date('2026-11-30T01:14:00.000Z')
  const auctionStart = new Date('2026-11-30T01:15:00.000Z')

  assert.equal(chinaDate(close), '2026-11-30')
  assert.equal(chinaMinuteOfDay(close), 15 * 60)
  assert.equal(isTradingHours(beforeClose), true)
  assert.equal(isTradingHours(close), false)
  // 集合竞价 09:15 起即向实时上游取数（09:14 仍视为盘前）
  assert.equal(isTradingHours(beforeAuction), false)
  assert.equal(isTradingHours(auctionStart), true)
  // 午间休市（11:30–13:00）仍属当日交易时段：上游保留 11:30 的冻结数据
  assert.equal(isTradingHours(lunchBreak), true)
  assert.equal(isCloseCaptureWindow(close), true)
  assert.equal(isCloseCaptureWindow(recoveryWindowEnd), false)
  assert.equal(isTradingDate('2026-10-05'), false)
  assert.equal(isTradingDate('2026-10-08'), true)
  assert.equal(isTradingDate('2026-11-29'), false)
  assert.equal(isTradingDate('2026-99-99'), false)
})

test('snapshot expires at 09:29 China time before the next trading session', () => {
  const expiry = snapshotExpiresAt('2026-11-27')
  assert.equal(expiry, Date.UTC(2026, 10, 30, 1, 29))
  assert.equal(nextTradingDate('2026-11-27'), '2026-11-30')
  assert.equal(nextTradingDate('2026-10-02'), '2026-10-08')
  assert.equal(expiry > Date.parse('2026-11-30T01:28:59.999Z'), true)
  assert.equal(expiry <= Date.parse('2026-11-30T01:29:00.000Z'), true)
})

test('calendar reports unknown dates beyond its published coverage', () => {
  assert.equal(isTradingDate('2028-01-03'), null)
  assert.equal(nextTradingDate('2027-12-31'), null)
  assert.equal(snapshotExpiresAt('2027-12-31'), null)
})
