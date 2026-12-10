import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const testDirectory = mkdtempSync(join(tmpdir(), 'capital-flow-close-'))
process.env.DB_PATH = join(testDirectory, 'test.db')

const [{ db }, closing] = await Promise.all([
  import('../server/db.mjs'),
  import('../server/closing-capital-flow.mjs'),
])

const afterClose = new Date('2026-11-30T07:01:00.000Z')

const insertUser = (email) =>
  Number(
    db.prepare(`
      INSERT INTO users (email, password_hash, password_salt, created_at, realtime_enabled)
      VALUES (?, 'hash', 'salt', ?, 1)
    `).run(email, Date.now()).lastInsertRowid,
  )

const insertWatchlist = (userId, deviceId, codes) =>
  db.prepare(`
    INSERT INTO realtime_watchlists (user_id, device_id, codes_json, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(userId, deviceId, JSON.stringify(codes), Date.now())

test('close capture aggregates devices, isolates accounts, retries claims, and serves snapshots without upstream calls', async (t) => {
  const firstUser = insertUser('first@example.test')
  const secondUser = insertUser('second@example.test')
  insertWatchlist(firstUser, 'device-000000000000000001', ['600000'])
  insertWatchlist(firstUser, 'device-000000000000000002', ['000001', '600000'])
  insertWatchlist(secondUser, 'device-000000000000000003', ['300750'])

  const liveDirection = {
    code: '600000',
    direction: 'inflow',
    norm: 0.3,
    inflowStrength: 0.4,
    outflowStrength: 0.1,
    recentNorm: 0.2,
    recentInflowStrength: 0.3,
    recentOutflowStrength: 0.1,
    amount: 100,
    bars: 240,
  }
  await closing.getCapitalDirectionForRequest({
    userId: firstUser,
    realtimeEnabled: true,
    codes: '600000',
    at: new Date('2026-11-30T06:30:00.000Z'),
    query: async () => ({ items: [liveDirection] }),
  })

  closing.saveLastGoodMarketFlow(
    {
      isTradingDay: true,
      date: '2026-11-30',
      marketTotal: {
        today: { mainNet: 123, superLargeNet: 45, smallNet: -12, combined: 156, amount: 999 },
        yesterday: { date: '2026-11-27', mainNet: 10, superLargeNet: 5, smallNet: -2, combined: 13, amount: 888 },
      },
      indices: [
        {
          code: '000001',
          name: '上证指数',
          today: { mainNet: 10, superLargeNet: 6, smallNet: -1 },
          yesterday: { date: '2026-11-27', mainNet: 3, superLargeNet: 2, smallNet: -1 },
        },
      ],
    },
    '2026-11-30',
  )

  const queriedStockBatches = []
  const queriedDirectionBatches = []
  const capture = await closing.captureClosingCapitalFlow({
    tradeDate: '2026-11-30',
    queryMarket: async () => ({
      isTradingDay: true,
      date: '2026-11-30',
      marketTotal: {
        today: { mainNet: null, superLargeNet: null, smallNet: null, combined: null, amount: null },
        yesterday: null,
      },
      indices: [
        {
          code: '000001',
          name: '上证指数',
          today: { mainNet: null, superLargeNet: null, smallNet: null },
          yesterday: null,
        },
      ],
    }),
    queryStocks: async (codes) => {
      queriedStockBatches.push(codes)
      return {
        stocks: codes.split(',').map((code) => ({
          code,
          name: `stock-${code}`,
          mainNet: Number(code),
        })),
      }
    },
    queryDirection: async (codes) => {
      queriedDirectionBatches.push(codes)
      return {
        items: codes.split(',').map((code) => ({
          code,
          direction: 'unknown',
          norm: null,
          recentNorm: null,
          bars: 0,
        })),
      }
    },
  })

  assert.deepEqual(capture, { captured: true, accounts: 2 })
  // 两个账号跨设备共有 600000：并集去重后只抓一次，且不按账号重复请求。
  assert.deepEqual(
    queriedStockBatches.map((codes) => codes.split(',').sort().join(',')),
    ['000001,300750,600000'],
  )
  assert.deepEqual(
    queriedDirectionBatches.map((codes) => codes.split(',').sort().join(',')),
    ['000001,300750,600000'],
  )
  const marketSnapshot = closing.getMarketCloseSnapshot(afterClose.getTime())
  assert.equal(marketSnapshot.marketTotal.today.mainNet, 123)
  assert.equal(marketSnapshot.marketTotal.yesterday.mainNet, 10)
  assert.equal(marketSnapshot.indices[0].today.mainNet, 10)
  assert.equal(marketSnapshot.indices[0].yesterday.mainNet, 3)

  const failedJob = '2026-11-27'
  db.prepare(`
    INSERT INTO capital_flow_close_jobs (trade_date, status, updated_at, last_error)
    VALUES (?, 'failed', ?, 'previous failure')
  `).run(failedJob, Date.now() - 31 * 1000)
  const staleJob = '2026-11-26'
  db.prepare(`
    INSERT INTO capital_flow_close_jobs (trade_date, status, updated_at, last_error)
    VALUES (?, 'running', ?, 'interrupted process')
  `).run(staleJob, Date.now() - 3 * 60 * 1000)

  for (const tradeDate of [failedJob, staleJob]) {
    const retried = await closing.captureClosingCapitalFlow({
      tradeDate,
      queryMarket: async () => ({
        isTradingDay: true,
        date: tradeDate,
        marketTotal: { today: { mainNet: 1 }, yesterday: null },
        indices: [],
      }),
      queryStocks: async () => ({ stocks: [] }),
      queryDirection: async () => ({ items: [] }),
    })
    assert.equal(retried.captured, true)
    assert.equal(
      db.prepare('SELECT status FROM capital_flow_close_jobs WHERE trade_date = ?').get(tradeDate).status,
      'complete',
    )
  }
  const duplicate = await closing.captureClosingCapitalFlow({
    tradeDate: '2026-11-30',
    queryMarket: async () => {
      throw new Error('completed close job was captured twice')
    },
  })
  assert.deepEqual(duplicate, { captured: false, reason: 'already-claimed' })

  await t.test('large watchlists are batched with bounded concurrency', async () => {
    const largeUser = insertUser('large@example.test')
    const codes = Array.from({ length: 51 }, (_, index) =>
      String(100000 + index),
    )
    insertWatchlist(largeUser, 'device-000000000000000004', codes)

    let activeStocks = 0
    let peakStocks = 0
    let activeDirections = 0
    let peakDirections = 0
    const stockBatchSizes = []
    const pause = () => new Promise((resolve) => setImmediate(resolve))
    const bounded = await closing.captureClosingCapitalFlow({
      tradeDate: '2026-11-25',
      queryMarket: async () => ({
        isTradingDay: true,
        date: '2026-11-25',
        marketTotal: { today: { mainNet: 1 }, yesterday: null },
        indices: [],
      }),
      queryStocks: async (batch) => {
        activeStocks += 1
        peakStocks = Math.max(peakStocks, activeStocks)
        stockBatchSizes.push(batch.split(',').length)
        await pause()
        activeStocks -= 1
        return { stocks: [] }
      },
      queryDirection: async () => {
        activeDirections += 1
        peakDirections = Math.max(peakDirections, activeDirections)
        await pause()
        activeDirections -= 1
        return { items: [] }
      },
    })

    assert.equal(bounded.captured, true)
    assert.ok(stockBatchSizes.every((size) => size <= 50))
    // 已有账号 3 只 + 该账号 51 只，并集去重后共 54 只，跨账号不重复请求。
    assert.equal(
      stockBatchSizes.reduce((total, size) => total + size, 0),
      54,
    )
    assert.ok(peakStocks <= 4)
    assert.ok(peakDirections <= 6)
  })

  await t.test('closed market and account endpoints read snapshots only', async () => {
    let upstreamCalls = 0
    const unexpectedQuery = async () => {
      upstreamCalls += 1
      throw new Error('closed-market request reached an upstream')
    }
    const market = await closing.getCapitalFlowForRequest({
      at: afterClose,
      query: unexpectedQuery,
    })
    const firstStocks = await closing.getStockCapitalFlowForRequest({
      userId: firstUser,
      codes: '600000,000001,300750',
      at: afterClose,
      query: unexpectedQuery,
    })
    const secondStocks = await closing.getStockCapitalFlowForRequest({
      userId: secondUser,
      codes: '300750,600000',
      at: afterClose,
      query: unexpectedQuery,
    })
    const direction = await closing.getCapitalDirectionForRequest({
      userId: firstUser,
      codes: '600000',
      at: afterClose,
      query: unexpectedQuery,
    })

    assert.equal(upstreamCalls, 0)
    assert.equal(market.marketTotal.today.mainNet, 123)
    assert.equal(market.isClosingSnapshot, true)
    assert.equal(firstStocks.stocks.find((stock) => stock.code === '600000').mainNet, 600000)
    assert.equal(firstStocks.stocks.find((stock) => stock.code === '300750').mainNet, null)
    assert.equal(secondStocks.stocks.find((stock) => stock.code === '300750').mainNet, 300750)
    assert.equal(secondStocks.stocks.find((stock) => stock.code === '600000').mainNet, null)
    assert.equal(direction.items[0].norm, 0.3)
    assert.equal(direction.items[0].direction, 'inflow')
  })

  await t.test('lunch break still queries upstream instead of reporting a closed market', async () => {
    let upstreamCalls = 0
    const lunchBreak = new Date('2026-11-30T03:45:00.000Z')
    const market = await closing.getCapitalFlowForRequest({
      at: lunchBreak,
      query: async () => {
        upstreamCalls += 1
        return {
          isTradingDay: true,
          date: '2026-11-30',
          marketTotal: { today: null, yesterday: null },
          indices: [{ code: '000001', name: '上证指数', series: [{ date: '2026-11-30' }] }],
        }
      },
    })
    assert.equal(upstreamCalls, 1)
    assert.equal(market.isTradingDay, true)
    assert.equal(market.isClosingSnapshot, undefined)
  })

  await t.test('expired snapshots are removed exactly at 09:29 on the next trading day', () => {
    const removed = closing.cleanupExpiredClosingSnapshots(
      Date.parse('2026-11-30T01:29:00.000Z'),
    )
    assert.equal(removed, 3)
    assert.equal(
      db.prepare('SELECT 1 FROM capital_flow_market_snapshots WHERE trade_date = ?').get('2026-11-27'),
      undefined,
    )
    assert.equal(
      db.prepare('SELECT 1 FROM capital_flow_user_snapshots WHERE trade_date = ?').get('2026-11-27'),
      undefined,
    )
    assert.ok(
      db.prepare('SELECT 1 FROM capital_flow_market_snapshots WHERE trade_date = ?').get('2026-11-30'),
    )
  })
})

after(() => {
  db.close()
  rmSync(testDirectory, { recursive: true, force: true })
})
