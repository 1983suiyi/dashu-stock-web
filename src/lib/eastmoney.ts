import type { DataSourceMeta, StockRecord } from '../types'
import { normalizeIndustry } from './industry'

/**
 * 东方财富数据中心公开接口。
 *
 * 选它的原因（均经实测确认）：
 * 1. 免费、无需注册、无需 token；
 * 2. 响应头返回 `Access-Control-Allow-Origin: *`，浏览器可直连，无需自建后端；
 * 3. 单次可覆盖全部 A 股，且估值/财务/行业字段齐全。
 *
 * 注意：这是公开网页接口而非官方 API，字段和参数可能随时调整，
 * 因此所有解析都做了空值兜底，失败时向上抛出以便界面降级。
 */
const BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get'

type RawRow = Record<string, unknown>

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '' || value === '-') {
    return null
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const toText = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)

type QueryParams = {
  reportName: string
  pageNumber: number
  pageSize: number
  sortColumns: string
  sortTypes: 1 | -1
  filter?: string
}

const appendCodeFilter = (filter: string | undefined, code?: string) =>
  code ? `${filter ?? ''}(SECURITY_CODE="${code}")` : filter

const queryPage = async (
  params: QueryParams,
): Promise<{ rows: RawRow[]; pages: number }> => {
  const url = new URL(BASE)
  url.searchParams.set('reportName', params.reportName)
  url.searchParams.set('columns', 'ALL')
  url.searchParams.set('pageNumber', String(params.pageNumber))
  url.searchParams.set('pageSize', String(params.pageSize))
  url.searchParams.set('sortColumns', params.sortColumns)
  url.searchParams.set('sortTypes', String(params.sortTypes))
  if (params.filter) url.searchParams.set('filter', params.filter)

  const response = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) {
    throw new Error(`数据接口返回 HTTP ${response.status}`)
  }

  const payload = (await response.json()) as {
    success?: boolean
    message?: string
    result?: { data?: RawRow[]; pages?: number } | null
  }

  if (!payload.success || !payload.result) {
    throw new Error(payload.message || '数据接口返回异常')
  }

  return {
    rows: payload.result.data ?? [],
    pages: payload.result.pages ?? 1,
  }
}

/** 限制并发，避免对公开接口造成压力或被限流 */
const mapLimit = async <T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = new Array(items.length)
  let cursor = 0

  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await task(items[index])
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  )
  return results
}

const PAGE_SIZE = 500
const CONCURRENCY = 5

const queryAll = async (
  params: Omit<QueryParams, 'pageNumber' | 'pageSize'>,
): Promise<RawRow[]> => {
  const first = await queryPage({ ...params, pageNumber: 1, pageSize: PAGE_SIZE })
  if (first.pages <= 1) return first.rows

  const remaining = Array.from(
    { length: first.pages - 1 },
    (_, index) => index + 2,
  )
  const rest = await mapLimit(remaining, CONCURRENCY, (pageNumber) =>
    queryPage({ ...params, pageNumber, pageSize: PAGE_SIZE }),
  )

  return rest.reduce<RawRow[]>((acc, page) => acc.concat(page.rows), first.rows)
}

/** 把某张报表最新一期的报告期锁定下来，保证财务数据口径一致 */
const latestReportDate = async (
  reportName: string,
  dateField: string,
): Promise<string> => {
  // 这些报表接口必须带 filter，否则返回 success:false；
  // 用「近一年」区间 + 按报告期倒序取第一条即可拿到最新报告期。
  const since = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)

  const page = await queryPage({
    reportName,
    pageNumber: 1,
    pageSize: 1,
    sortColumns: dateField,
    sortTypes: -1,
    filter: `(${dateField}>='${since}')`,
  })

  const value = toText(page.rows[0]?.[dateField])
  if (!value) throw new Error('未能获取最新报告期')
  return value.slice(0, 10)
}

/** 取最近一个交易日：按区间倒序取第一条，可自动跳过周末与节假日 */
const latestTradeDateFor = async (
  reportName: string,
  dateField = 'TRADE_DATE',
): Promise<string> => {
  const since = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)

  const page = await queryPage({
    reportName,
    pageNumber: 1,
    pageSize: 1,
    sortColumns: dateField,
    sortTypes: -1,
    filter: `(${dateField}>='${since}')`,
  })

  const value = toText(page.rows[0]?.[dateField])
  if (!value) throw new Error('未能获取最新交易日')
  return value.slice(0, 10)
}

const latestTradeDate = async () => latestTradeDateFor('RPT_VALUEANALYSIS_DET')

const isAShare = (secucode: string) =>
  /\.(SH|SZ|BJ)$/.test(secucode) && !secucode.startsWith('9')

/**
 * 近 12 个月「已实施」的现金分红，按每股税前派息汇总（单位：元/股）。
 *
 * 口径：只统计除权除息日落在近 12 个月的记录（`EX_DIVIDEND_DATE`），
 * 因此未实施、仅为预案的方案不会计入，与「已到手的分红」一致。
 * 报表字段 `PRETAX_BONUS_RMB` 的含义是「每 10 股派息(税前)元」，故需除以 10。
 */
const fetchDividendPerShare = async (code?: string): Promise<Map<string, number>> => {
  const since = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)

  const rows = await queryAll({
    reportName: 'RPT_SHAREBONUS_DET',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: appendCodeFilter(`(EX_DIVIDEND_DATE>='${since}')`, code),
  })

  const perShare = new Map<string, number>()
  for (const row of rows) {
    const code = toText(row.SECURITY_CODE)
    const bonusPerTen = toNumber(row.PRETAX_BONUS_RMB)
    if (!code || bonusPerTen === null) continue
    perShare.set(code, (perShare.get(code) ?? 0) + bonusPerTen / 10)
  }
  return perShare
}

/**
 * 股息率(%) = 近 12 个月每股税前派息 / 现价 × 100。
 * 期间没有分红记录时按 0% 处理（而非 null），否则「股息率 > 1%」的过滤会被空值绕过。
 */
const dividendYieldOf = (
  perShare: number | undefined,
  price: number | null,
): number | null => {
  if (price === null || price <= 0) return null
  if (!perShare || perShare <= 0) return 0
  return Number(((perShare / price) * 100).toFixed(2))
}

/** 最新报告期商誉占净资产比例(%)。页面对应数据中心「商誉」明细表。 */
const fetchGoodwillRatios = async (code?: string): Promise<Map<string, number>> => {
  const reportDate = await latestReportDate(
    'RPT_GOODWILL_STOCKDETAILS',
    'REPORT_DATE',
  )
  const rows = await queryAll({
    reportName: 'RPT_GOODWILL_STOCKDETAILS',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: appendCodeFilter(`(REPORT_DATE='${reportDate}')`, code),
  })

  const ratios = new Map<string, number>()
  for (const row of rows) {
    const code = toText(row.SECURITY_CODE)
    const ratio = toNumber(row.SUMSHEQUITY_RATIO)
    if (!code || ratio === null) continue
    ratios.set(code, Number((ratio * 100).toFixed(2)))
  }
  return ratios
}

/**
 * 最新报告期股权质押比例(%)与数据日期。
 *
 * 数据源：东方财富「股权质押」最新统计表 RPT_CSDC_LIST_NEWEST，
 * 原始口径为中国结算(CSDC)周报的「全部股东质押股数合计 / 总股本」。
 *
 * 注意：CSDC 周报只收录仍有未解押质押的证券。某只股票全部解押后便不再出现在
 * 后续周报中，NEWEST 表会保留解押前最后一期数据（可能是数年前的旧比例）。
 * 因此这里以全市场最新报告期为基准，凡 TRADE_DATE 落后超过 14 天的，
 * 判定为已无当前质押，比例置 0，同时保留原始日期供 UI 展示。
 */
const fetchPledgeRatios = async (
  code?: string,
): Promise<Map<string, { ratio: number; tradeDate: string }>> => {
  // 全市场最新一期 CSDC 报告日：单股查询时结果集只有该股票自己，
  // 必须单独查全表最新日期，否则已解押股票的旧数据永远不会被判过期。
  const latestPage = await queryPage({
    reportName: 'RPT_CSDC_LIST_NEWEST',
    pageNumber: 1,
    pageSize: 1,
    sortColumns: 'TRADE_DATE',
    sortTypes: -1,
  })
  const latestDate = toText(latestPage.rows[0]?.TRADE_DATE).slice(0, 10)
  const cutoff = latestDate
    ? new Date(latestDate).getTime() - 14 * 24 * 60 * 60 * 1000
    : 0

  const rows = await queryAll({
    reportName: 'RPT_CSDC_LIST_NEWEST',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: code ? `(SECURITY_CODE="${code}")` : undefined,
  })

  const ratios = new Map<string, { ratio: number; tradeDate: string }>()
  for (const row of rows) {
    const code = toText(row.SECURITY_CODE)
    const ratio = toNumber(row.PLEDGE_RATIO)
    if (!code || ratio === null) continue
    const tradeDate = toText(row.TRADE_DATE).slice(0, 10)
    const stale =
      cutoff > 0 && tradeDate && new Date(tradeDate).getTime() < cutoff
    ratios.set(code, {
      ratio: stale ? 0 : Number(ratio.toFixed(2)),
      tradeDate,
    })
  }
  return ratios
}

/**
 * 最新报告期经营活动现金流净额（元）。页面对应数据中心「现金流量表」明细。
 * 扫雷只用「经营活动」口径：投资/筹资现金流的方向更多取决于扩张节奏，不宜直接当风险。
 */
const fetchOperatingCashFlows = async (code?: string): Promise<Map<string, number>> => {
  const reportDate = await latestReportDate('RPT_DMSK_FN_CASHFLOW', 'REPORT_DATE')
  const rows = await queryAll({
    reportName: 'RPT_DMSK_FN_CASHFLOW',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: appendCodeFilter(`(REPORT_DATE='${reportDate}')`, code),
  })

  const values = new Map<string, number>()
  for (const row of rows) {
    const code = toText(row.SECURITY_CODE)
    const value = toNumber(row.NETCASH_OPERATE)
    if (!code || value === null) continue
    values.set(code, value)
  }
  return values
}

export type FetchProgress = (message: string) => void

export type RealMarketData = {
  stocks: StockRecord[]
  meta: DataSourceMeta
}

const toStockRecord = (
  row: RawRow,
  extras: {
    debtRatio: number | null
    roe: number | null
    dividendPerShare?: number
    goodwillRatio?: number
    pledge?: { ratio: number; tradeDate: string }
    operatingCashFlow?: number | null
    parentNetProfit?: number | null
    deductedNetProfit?: number | null
  },
): StockRecord | null => {
  const secucode = toText(row.SECUCODE)
  const code = toText(row.SECURITY_CODE)
  if (!code) return null
  if (secucode && !isAShare(secucode)) return null

  const name = toText(row.SECURITY_NAME_ABBR)
  if (!name || name.includes('退')) return null

  const sourceIndustry = toText(row.BOARD_NAME) || '未分类'
  const { sector, industry } = normalizeIndustry(sourceIndustry)
  const price = toNumber(row.CLOSE_PRICE)

  return {
    code,
    name,
    sector,
    industry,
    sourceIndustry,
    price,
    pb: toNumber(row.PB_MRQ),
    pe: toNumber(row.PE_TTM),
    ps: toNumber(row.PS_TTM),
    roe: extras.roe,
    debtRatio: extras.debtRatio,
    marketCap: toNumber(row.TOTAL_MARKET_CAP),
    dividendYield: dividendYieldOf(extras.dividendPerShare, price),
    goodwillRatio: extras.goodwillRatio ?? 0,
    pledgeRatio: extras.pledge?.ratio ?? 0,
    pledgeDate: extras.pledge?.tradeDate,
    operatingCashFlow: extras.operatingCashFlow ?? null,
    parentNetProfit: extras.parentNetProfit ?? null,
    deductedNetProfit: extras.deductedNetProfit ?? null,
    highPrice1y: null,
    lowPrice1y: null,
    lowPrice3y: null,
    isST: /ST/i.test(name),
  }
}

/**
 * 拉取全市场真实数据并合并成 StockRecord。
 * 数据来源分三张表：估值分析、资产负债表、业绩报表。
 */
export const fetchRealMarketData = async (
  onProgress?: FetchProgress,
): Promise<RealMarketData> => {
  onProgress?.('正在获取最新交易日…')
  const tradeDate = await latestTradeDate()

  onProgress?.(`正在获取全市场估值数据（${tradeDate}）…`)
  const valuationRows = await queryAll({
    reportName: 'RPT_VALUEANALYSIS_DET',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: `(TRADE_DATE='${tradeDate}')`,
  })

  onProgress?.('正在获取最近一期资产负债数据…')
  const balanceDate = await latestReportDate('RPT_DMSK_FN_BALANCE', 'REPORT_DATE')
  const balanceRows = await queryAll({
    reportName: 'RPT_DMSK_FN_BALANCE',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: `(REPORT_DATE='${balanceDate}')`,
  })

  onProgress?.('正在获取最近一期业绩数据…')
  // 注意：该报表的日期字段是 REPORTDATE，没有下划线
  const profitDate = await latestReportDate('RPT_LICO_FN_CPD', 'REPORTDATE')
  const profitRows = await queryAll({
    reportName: 'RPT_LICO_FN_CPD',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: `(REPORTDATE='${profitDate}')`,
  })

  onProgress?.('正在获取最近一期利润表数据…')
  const incomeDate = await latestReportDate('RPT_DMSK_FN_INCOME', 'REPORT_DATE')
  const incomeRows = await queryAll({
    reportName: 'RPT_DMSK_FN_INCOME',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: `(REPORT_DATE='${incomeDate}')`,
  })

  onProgress?.('正在获取近 12 个月分红数据…')
  const dividendPerShare = await fetchDividendPerShare()

  onProgress?.('正在获取最新商誉、质押与现金流数据…')
  const [goodwillRatios, pledgeRatios, operatingCashFlows] = await Promise.all([
    fetchGoodwillRatios(),
    fetchPledgeRatios(),
    fetchOperatingCashFlows(),
  ])

  onProgress?.('正在合并数据…')

  const debtByCode = new Map<string, number | null>()
  for (const row of balanceRows) {
    const code = toText(row.SECURITY_CODE)
    if (code) debtByCode.set(code, toNumber(row.DEBT_ASSET_RATIO))
  }

  const roeByCode = new Map<string, number | null>()
  const profitByCode = new Map<string, number | null>()
  for (const row of profitRows) {
    const code = toText(row.SECURITY_CODE)
    if (!code) continue
    roeByCode.set(code, toNumber(row.WEIGHTAVG_ROE))
    profitByCode.set(code, toNumber(row.PARENT_NETPROFIT))
  }

  // 扣非归母净利润来自利润表（业绩报表无此字段）
  const deductedProfitByCode = new Map<string, number | null>()
  for (const row of incomeRows) {
    const code = toText(row.SECURITY_CODE)
    if (code) deductedProfitByCode.set(code, toNumber(row.DEDUCT_PARENT_NETPROFIT))
  }

  const stocks: StockRecord[] = []
  const seen = new Set<string>()

  for (const row of valuationRows) {
    const secucode = toText(row.SECUCODE)
    const code = toText(row.SECURITY_CODE)
    if (!code || seen.has(code)) continue
    if (secucode && !isAShare(secucode)) continue

    seen.add(code)
    const stock = toStockRecord(row, {
      roe: roeByCode.get(code) ?? null,
      debtRatio: debtByCode.get(code) ?? null,
      dividendPerShare: dividendPerShare.get(code),
      goodwillRatio: goodwillRatios.get(code) ?? 0,
      pledge: pledgeRatios.get(code),
      operatingCashFlow: operatingCashFlows.get(code),
      parentNetProfit: profitByCode.get(code) ?? null,
      deductedNetProfit: deductedProfitByCode.get(code) ?? null,
    })
    if (stock) stocks.push(stock)
  }

  if (stocks.length === 0) {
    throw new Error('未解析到任何股票数据')
  }

  return {
    stocks,
    meta: {
      name: '东方财富数据中心（公开接口）',
      tradeDate,
      reportDate: `${profitDate} / ${balanceDate}`,
      total: stocks.length,
      klineCount: 0,
      fetchedAt: new Date().toLocaleString('zh-CN'),
    },
  }
}

export const fetchStockByCode = async (
  code: string,
  onProgress?: FetchProgress,
): Promise<StockRecord | null> => {
  onProgress?.(`正在补齐 ${code} 的最新估值数据…`)
  const tradeDate = await latestTradeDate()
  const valuationRows = await queryAll({
    reportName: 'RPT_VALUEANALYSIS_DET',
    sortColumns: 'SECURITY_CODE',
    sortTypes: 1,
    filter: `(TRADE_DATE='${tradeDate}')(SECURITY_CODE="${code}")`,
  })
  const valuationRow = valuationRows[0]
  if (!valuationRow) return null

  onProgress?.(`正在补齐 ${code} 的财务与风险数据…`)
  const [balanceDate, profitDate, incomeDate] = await Promise.all([
    latestReportDate('RPT_DMSK_FN_BALANCE', 'REPORT_DATE'),
    latestReportDate('RPT_LICO_FN_CPD', 'REPORTDATE'),
    latestReportDate('RPT_DMSK_FN_INCOME', 'REPORT_DATE'),
  ])

  const [
    balanceRows,
    profitRows,
    incomeRows,
    dividendPerShare,
    goodwillRatios,
    pledgeRatios,
    operatingCashFlows,
  ] = await Promise.all([
    queryAll({
      reportName: 'RPT_DMSK_FN_BALANCE',
      sortColumns: 'SECURITY_CODE',
      sortTypes: 1,
      filter: `(REPORT_DATE='${balanceDate}')(SECURITY_CODE="${code}")`,
    }),
    queryAll({
      reportName: 'RPT_LICO_FN_CPD',
      sortColumns: 'SECURITY_CODE',
      sortTypes: 1,
      filter: `(REPORTDATE='${profitDate}')(SECURITY_CODE="${code}")`,
    }),
    queryAll({
      reportName: 'RPT_DMSK_FN_INCOME',
      sortColumns: 'SECURITY_CODE',
      sortTypes: 1,
      filter: `(REPORT_DATE='${incomeDate}')(SECURITY_CODE="${code}")`,
    }),
    fetchDividendPerShare(code),
    fetchGoodwillRatios(code),
    fetchPledgeRatios(code),
    fetchOperatingCashFlows(code),
  ])

  return toStockRecord(valuationRow, {
    debtRatio: toNumber(balanceRows[0]?.DEBT_ASSET_RATIO),
    roe: toNumber(profitRows[0]?.WEIGHTAVG_ROE),
    dividendPerShare: dividendPerShare.get(code),
    goodwillRatio: goodwillRatios.get(code) ?? 0,
    pledge: pledgeRatios.get(code),
    operatingCashFlow: operatingCashFlows.get(code),
    parentNetProfit: toNumber(profitRows[0]?.PARENT_NETPROFIT),
    deductedNetProfit: toNumber(incomeRows[0]?.DEDUCT_PARENT_NETPROFIT),
  })
}
