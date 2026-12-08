import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CALENDAR = JSON.parse(
  readFileSync(fileURLToPath(new URL('./trading-calendar.json', import.meta.url)), 'utf8'),
)
const CLOSED_WEEKDAYS = new Set(CALENDAR.closedWeekdays)
const COVERAGE_THROUGH = CALENDAR.coverageThrough
const TIME_ZONE = 'Asia/Shanghai'

const datePartsAt = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]))
}

export const chinaDate = (date = new Date()) => {
  const parts = datePartsAt(date)
  return `${parts.year}-${parts.month}-${parts.day}`
}

export const chinaMinuteOfDay = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return Number(values.hour) * 60 + Number(values.minute)
}

export const isTradingDate = (dateString) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) return false
  const date = new Date(`${dateString}T00:00:00Z`)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dateString) {
    return false
  }
  if (dateString > COVERAGE_THROUGH) return null
  const weekday = date.getUTCDay()
  return weekday !== 0 && weekday !== 6 && !CLOSED_WEEKDAYS.has(dateString)
}

export const nextTradingDate = (dateString) => {
  const date = new Date(`${dateString}T00:00:00Z`)
  for (let offset = 1; offset <= 370; offset += 1) {
    date.setUTCDate(date.getUTCDate() + 1)
    const candidate = date.toISOString().slice(0, 10)
    const trading = isTradingDate(candidate)
    if (trading === null) return null
    if (trading) return candidate
  }
  return null
}

export const snapshotExpiresAt = (tradeDate) => {
  const nextDate = nextTradingDate(tradeDate)
  if (!nextDate) return null
  const [year, month, day] = nextDate.split('-').map(Number)
  // 09:29 Asia/Shanghai is 01:29 UTC (Shanghai does not observe DST).
  return Date.UTC(year, month - 1, day, 1, 29)
}

export const isAfterClose = (date = new Date()) => chinaMinuteOfDay(date) >= 15 * 60

export const isMarketOpen = (date = new Date()) => {
  const dateString = chinaDate(date)
  const minute = chinaMinuteOfDay(date)
  const inMorningSession = minute >= 9 * 60 + 30 && minute < 11 * 60 + 30
  const inAfternoonSession = minute >= 13 * 60 && minute < 15 * 60
  return (
    isTradingDate(dateString) === true &&
    (inMorningSession || inAfternoonSession)
  )
}

export const isCloseCaptureWindow = (date = new Date()) => {
  const minute = chinaMinuteOfDay(date)
  // Retry after a brief outage or process restart, while still capturing near the close.
  return minute >= 15 * 60 && minute < 15 * 60 + 15
}

export const isCalendarCoveredThrough = (dateString) =>
  dateString <= COVERAGE_THROUGH

export const tradingCalendarMetadata = () => ({
  coverageThrough: COVERAGE_THROUGH,
  sources: [...CALENDAR.sources],
})
