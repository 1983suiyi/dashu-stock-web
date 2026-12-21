import { useEffect, useMemo, useRef, useState } from 'react'
import type { MarketValuationResponse } from '../types'
import { downloadCsv, toCsv, type CsvCell } from '../lib/csv'
import {
  computeValuationStats,
  findStartIndexByYears,
} from '../lib/market-valuation'
import { ValuationZoneBanner } from './ValuationZoneBanner'

type Props = {
  data: MarketValuationResponse
}

const MAIN_WIDTH = 960
const MAIN_HEIGHT = 360
const MAIN_PAD = { top: 26, right: 28, bottom: 36, left: 60 }
const MAIN_INNER_W = MAIN_WIDTH - MAIN_PAD.left - MAIN_PAD.right
const MAIN_INNER_H = MAIN_HEIGHT - MAIN_PAD.top - MAIN_PAD.bottom

const BRUSH_WIDTH = 960
const BRUSH_HEIGHT = 72
const BRUSH_PAD = { top: 12, right: 28, bottom: 20, left: 60 }
const BRUSH_INNER_W = BRUSH_WIDTH - BRUSH_PAD.left - BRUSH_PAD.right
const BRUSH_INNER_H = BRUSH_HEIGHT - BRUSH_PAD.top - BRUSH_PAD.bottom

/** 区间快捷按钮：'all' 表示全部，其余为年数 */
const RANGE_PRESETS: Array<{ key: string; label: string; years: number | 'all' }> = [
  { key: 'all', label: '全部', years: 'all' },
  { key: '10y', label: '近10年', years: 10 },
  { key: '5y', label: '近5年', years: 5 },
  { key: '3y', label: '近3年', years: 3 },
  { key: '1y', label: '近1年', years: 1 },
  { key: '6m', label: '近半年', years: 0.5 },
]

type Pt = { x: number; y: number }

const buildSegments = (
  values: (number | null)[],
  toX: (index: number) => number,
  toY: (value: number) => number,
): Pt[][] => {
  const segments: Pt[][] = []
  let current: Pt[] = []
  values.forEach((value, index) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      if (current.length > 0) segments.push(current)
      current = []
      return
    }
    current.push({ x: toX(index), y: toY(value) })
  })
  if (current.length > 0) segments.push(current)
  return segments
}

const toPath = (points: Pt[]) =>
  points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    .join(' ')

const fmt = (value: number | null, digits = 2) =>
  value === null || !Number.isFinite(value) ? '—' : value.toFixed(digits)

const fmtPct = (value: number | null, digits = 2) =>
  value === null || !Number.isFinite(value)
    ? '—'
    : `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`

/** 全市场 PB 月度走势 + 历史分位参考带，支持样本区间选择与导出 */
export const MarketValuationSection = ({ data }: Props) => {
  const dates = data.dates
  const values = data.weighted
  const total = dates.length

  const [range, setRange] = useState<{ start: number; end: number }>(() => ({
    start: 0,
    end: Math.max(0, total - 1),
  }))
  const [showRef, setShowRef] = useState(true)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const mainRef = useRef<SVGSVGElement | null>(null)
  const brushRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<{
    mode: 'start' | 'end' | 'move'
    anchor: number
    originStart: number
    originEnd: number
  } | null>(null)

  // 数据变化时重置到全部区间
  useEffect(() => {
    setRange({ start: 0, end: Math.max(0, total - 1) })
  }, [total])

  const start = Math.min(range.start, Math.max(0, total - 1))
  const end = Math.min(Math.max(range.end, start), Math.max(0, total - 1))

  const stats = useMemo(
    () => computeValuationStats(dates, values, start, end),
    [dates, values, start, end],
  )

  const windowValues = useMemo(() => values.slice(start, end + 1), [values, start, end])
  const windowDates = useMemo(() => dates.slice(start, end + 1), [dates, start, end])

  /** 最新值在所选区间内的历史分位（0~100，越低越接近区间底部） */
  const latestPercentile = useMemo(() => {
    const nums = windowValues.filter(
      (value): value is number => typeof value === 'number' && Number.isFinite(value),
    )
    if (nums.length === 0 || stats.latest === null) return null
    const below = nums.filter((value) => value <= (stats.latest as number)).length
    return (below / nums.length) * 100
  }, [windowValues, stats.latest])

  const scale = useMemo(() => {
    const nums = windowValues.filter(
      (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0,
    )
    if (showRef) {
      for (const ref of [stats.p30, stats.p70, stats.median]) {
        if (typeof ref === 'number' && Number.isFinite(ref)) nums.push(ref)
      }
    }
    if (nums.length === 0) return null
    let min = Math.min(...nums)
    let max = Math.max(...nums)
    if (max === min) {
      max = min * 1.1
      min = min * 0.9
    }
    const span = max - min
    min -= span * 0.08
    max += span * 0.08
    return { min, max }
  }, [windowValues, showRef, stats.p30, stats.p70, stats.median])

  const count = windowValues.length
  const toX = (index: number) =>
    MAIN_PAD.left + (count <= 1 ? 0 : (index / (count - 1)) * MAIN_INNER_W)
  const toY = (value: number) =>
    scale === null
      ? MAIN_PAD.top
      : MAIN_PAD.top + (1 - (value - scale.min) / (scale.max - scale.min)) * MAIN_INNER_H

  const segments = useMemo(
    () => (scale === null ? [] : buildSegments(windowValues, toX, toY)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [windowValues, scale, count],
  )

  const yearTicks = useMemo(() => {
    const ticks: { index: number; label: string }[] = []
    let lastYear = ''
    windowDates.forEach((date, index) => {
      const year = date.slice(0, 4)
      if (year !== lastYear) {
        ticks.push({ index, label: year })
        lastYear = year
      }
    })
    return ticks
  }, [windowDates])

  const lastValidIndex = useMemo(() => {
    for (let index = windowValues.length - 1; index >= 0; index -= 1) {
      const value = windowValues[index]
      if (typeof value === 'number' && Number.isFinite(value)) return index
    }
    return null
  }, [windowValues])

  // 迷你缩略图（全量序列）坐标
  const brushNums = useMemo(
    () => values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)),
    [values],
  )
  const brushScale = useMemo(() => {
    if (brushNums.length === 0) return null
    let min = Math.min(...brushNums)
    let max = Math.max(...brushNums)
    if (max === min) {
      max = min * 1.1
      min = min * 0.9
    }
    const span = max - min
    return { min: min - span * 0.1, max: max + span * 0.1 }
  }, [brushNums])
  const toBrushX = (index: number) =>
    BRUSH_PAD.left + (total <= 1 ? 0 : (index / (total - 1)) * BRUSH_INNER_W)
  const toBrushY = (value: number) =>
    brushScale === null
      ? BRUSH_PAD.top
      : BRUSH_PAD.top +
        (1 - (value - brushScale.min) / (brushScale.max - brushScale.min)) * BRUSH_INNER_H
  const brushSegments = useMemo(
    () => (brushScale === null ? [] : buildSegments(values, toBrushX, toBrushY)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [values, brushScale, total],
  )

  const applyPreset = (years: number | 'all') => {
    if (years === 'all') {
      setRange({ start: 0, end: total - 1 })
      return
    }
    setRange({ start: findStartIndexByYears(dates, years), end: total - 1 })
  }

  const activePreset = useMemo(() => {
    if (start === 0 && end === total - 1) return 'all'
    for (const preset of RANGE_PRESETS) {
      if (preset.years === 'all') continue
      if (findStartIndexByYears(dates, preset.years) === start && end === total - 1) {
        return preset.key
      }
    }
    return ''
  }, [start, end, total, dates])

  const moveTo = (clientX: number) => {
    const rect = mainRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0 || count === 0) return
    const svgX = ((clientX - rect.left) / rect.width) * MAIN_WIDTH
    const ratio = (svgX - MAIN_PAD.left) / MAIN_INNER_W
    const index = Math.round(ratio * (count - 1))
    setHoverIndex(Math.min(count - 1, Math.max(0, index)))
  }

  const indexFromBrushX = (clientX: number) => {
    const rect = brushRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0 || total <= 1) return 0
    const svgX = ((clientX - rect.left) / rect.width) * BRUSH_WIDTH
    const ratio = (svgX - BRUSH_PAD.left) / BRUSH_INNER_W
    return Math.min(total - 1, Math.max(0, Math.round(ratio * (total - 1))))
  }

  const onHandleDown = (mode: 'start' | 'end' | 'move') => (event: React.PointerEvent) => {
    event.preventDefault()
    event.stopPropagation()
    dragRef.current = {
      mode,
      anchor: indexFromBrushX(event.clientX),
      originStart: start,
      originEnd: end,
    }
    brushRef.current?.setPointerCapture(event.pointerId)
  }

  const onBrushMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || total === 0) return
    const index = indexFromBrushX(event.clientX)
    if (drag.mode === 'start') {
      setRange((prev) => ({ start: Math.min(index, prev.end), end: prev.end }))
    } else if (drag.mode === 'end') {
      setRange((prev) => ({ start: prev.start, end: Math.max(index, prev.start) }))
    } else {
      const width = drag.originEnd - drag.originStart
      let nextStart = drag.originStart + (index - drag.anchor)
      nextStart = Math.max(0, Math.min(total - 1 - width, nextStart))
      setRange({ start: nextStart, end: nextStart + width })
    }
  }

  const onBrushUp = (event: React.PointerEvent<SVGSVGElement>) => {
    dragRef.current = null
    if (brushRef.current?.hasPointerCapture(event.pointerId)) {
      brushRef.current.releasePointerCapture(event.pointerId)
    }
  }

  const handleExport = () => {
    const rows: CsvCell[][] = []
    for (let i = start; i <= end; i += 1) {
      const value = values[i]
      if (typeof value !== 'number' || !Number.isFinite(value)) continue
      const median = data.median[i]
      rows.push([
        dates[i],
        value.toFixed(3),
        typeof median === 'number' && Number.isFinite(median) ? median.toFixed(3) : '',
      ])
    }
    if (rows.length === 0) return
    const filename = `市场PB_${stats.fromDate ?? 'start'}_${stats.toDate ?? 'end'}.csv`
    downloadCsv(filename, toCsv(['日期', '市场PB', '全市场中位数PB'], rows))
  }

  const hoverValue = hoverIndex === null ? null : windowValues[hoverIndex] ?? null
  const hoverDate = hoverIndex === null ? null : windowDates[hoverIndex]
  const hoverMedian = hoverIndex === null ? null : data.median[start + hoverIndex] ?? null
  const hoverX = hoverIndex === null ? 0 : toX(hoverIndex)
  const hoverY =
    typeof hoverValue === 'number' ? toY(hoverValue) : MAIN_PAD.top + MAIN_INNER_H / 2
  const tooltipLeft = hoverX > MAIN_WIDTH - 180 ? hoverX - 168 : hoverX + 12

  const percentileTone =
    latestPercentile === null ? 'muted' : latestPercentile <= 30 ? 'low' : latestPercentile <= 70 ? 'mid' : 'high'

  return (
    <div className="mv-wrap">
      <div className="mv-head">
        <div>
          <span className="eyebrow">沪深市场 · 估值监测</span>
          <h2>PB 值与历史分位数走势</h2>
        </div>
        <div className="mv-head-meta">
          <div>
            <span>最新 PB</span>
            <strong>{fmt(stats.latest)}</strong>
          </div>
          <div>
            <span>历史分位</span>
            <strong className={`mv-percentile ${percentileTone}`}>
              {latestPercentile === null ? '—' : `${latestPercentile.toFixed(1)}%`}
            </strong>
          </div>
        </div>
      </div>

      <ValuationZoneBanner percentile={latestPercentile} subject="全市场" />

      <div className="mv-sample">
        样本区间 {stats.fromDate ?? '—'} — {stats.toDate ?? '—'} · {stats.months} 个采样月
        {showRef && (
          <>
            {' '}
            · 参考线：中位数 {fmt(stats.median)} / 70%分位 {fmt(stats.p70)} / 30%分位{' '}
            {fmt(stats.p30)}
          </>
        )}
      </div>

      <p className="mv-copy">
        <strong>怎么看：</strong>
        市场 PB 越低，代表整个市场相对它自己的账面净资产越「便宜」，越高越「贵」。别只看绝对值，重点看
        <strong>历史分位</strong>：分位低（如 10%~30%）说明比过去大多数时候更便宜，适合逢低多投、定投加档；
        分位高则应控制仓位、别追高。它是判断长期赔率的参考，不代表短期一定涨跌。
      </p>

      <div className="metric-grid mv-metric-grid">
        <article className="metric-card">
          <span>最新 PB 值</span>
          <strong>{fmt(stats.latest)}</strong>
          <small>截至 {stats.latestDate ?? '—'}</small>
        </article>
        <article className="metric-card">
          <span>相对中位数（{fmt(stats.median)}）</span>
          <strong className={stats.relativeToMedian !== null && stats.relativeToMedian < 0 ? 'mv-good' : ''}>
            {fmtPct(stats.relativeToMedian)}
          </strong>
          <small>
            {stats.relativeToMedian === null
              ? '—'
              : stats.relativeToMedian < 0
                ? `低于中位数 ${Math.abs(stats.relativeToMedian).toFixed(1)}%`
                : `高于中位数 ${stats.relativeToMedian.toFixed(1)}%`}
          </small>
        </article>
        <article className="metric-card">
          <span>选中区间涨跌</span>
          <strong>{fmtPct(stats.changePct)}</strong>
          <small>
            {stats.fromDate ?? '—'} → {stats.toDate ?? '—'}（{stats.months} 个采样月）
          </small>
        </article>
        <article className="metric-card">
          <span>选中区间极值</span>
          <strong>
            {fmt(stats.min)} — {fmt(stats.max)}
          </strong>
          <small>
            区间均值 {fmt(stats.mean)} · 振幅{' '}
            {stats.amplitude === null ? '—' : `${(stats.amplitude * 100).toFixed(1)}%`}
          </small>
        </article>
      </div>

      <div className="mv-chart">
        <div className="mv-chart-head">
          <strong>PB 走势与分位数参考带</strong>
          <span className="mv-hint">拖动下方滑块可缩放查看任意时段，鼠标悬停读取当日数值</span>
        </div>

        <div className="mv-controls">
          <div className="mv-presets">
            {RANGE_PRESETS.map((preset) => (
              <button
                key={preset.key}
                type="button"
                className={activePreset === preset.key ? 'mv-chip active' : 'mv-chip'}
                onClick={() => applyPreset(preset.years)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className="mv-actions">
            <button
              type="button"
              className={showRef ? 'mv-chip active' : 'mv-chip'}
              onClick={() => setShowRef((prev) => !prev)}
            >
              参考线
            </button>
            <button type="button" className="mv-chip" onClick={handleExport}>
              导出区间 CSV
            </button>
          </div>
        </div>

        {scale === null ? (
          <p className="helper-text">所选区间暂无可用的 PB 数据。</p>
        ) : (
          <>
            <div className="mv-legend">
              <span className="mv-legend-item">
                <i className="mv-line pb" />
                PB 值
              </span>
              {showRef && (
                <>
                  <span className="mv-legend-item">
                    <i className="mv-line median" />
                    中位数 {fmt(stats.median)}
                  </span>
                  <span className="mv-legend-item">
                    <i className="mv-line p70" />
                    70%分位 {fmt(stats.p70)}
                  </span>
                  <span className="mv-legend-item">
                    <i className="mv-line p30" />
                    30%分位 {fmt(stats.p30)}
                  </span>
                </>
              )}
            </div>

            <svg
              ref={mainRef}
              viewBox={`0 0 ${MAIN_WIDTH} ${MAIN_HEIGHT}`}
              role="img"
              aria-label="市场 PB 与历史分位数走势"
            >
              {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                const y = MAIN_PAD.top + ratio * MAIN_INNER_H
                const value = scale.max - ratio * (scale.max - scale.min)
                return (
                  <g key={ratio}>
                    <line
                      x1={MAIN_PAD.left}
                      y1={y}
                      x2={MAIN_WIDTH - MAIN_PAD.right}
                      y2={y}
                      className="mv-grid"
                    />
                    <text x={MAIN_PAD.left - 8} y={y + 4} className="mv-axis" textAnchor="end">
                      {value.toFixed(value >= 10 ? 0 : 2)}
                    </text>
                  </g>
                )
              })}

              {yearTicks.map((tick) => (
                <text
                  key={tick.label}
                  x={toX(tick.index)}
                  y={MAIN_HEIGHT - 12}
                  className="mv-axis"
                  textAnchor="middle"
                >
                  {tick.label}
                </text>
              ))}

              {showRef && stats.p70 !== null && (
                <line
                  x1={MAIN_PAD.left}
                  y1={toY(stats.p70)}
                  x2={MAIN_WIDTH - MAIN_PAD.right}
                  y2={toY(stats.p70)}
                  className="mv-ref p70"
                />
              )}
              {showRef && stats.median !== null && (
                <line
                  x1={MAIN_PAD.left}
                  y1={toY(stats.median)}
                  x2={MAIN_WIDTH - MAIN_PAD.right}
                  y2={toY(stats.median)}
                  className="mv-ref median"
                />
              )}
              {showRef && stats.p30 !== null && (
                <line
                  x1={MAIN_PAD.left}
                  y1={toY(stats.p30)}
                  x2={MAIN_WIDTH - MAIN_PAD.right}
                  y2={toY(stats.p30)}
                  className="mv-ref p30"
                />
              )}

              {segments.map((segment, index) => (
                <path key={`mv-line-${index}`} d={toPath(segment)} className="mv-line-path" />
              ))}

              {stats.latest !== null && lastValidIndex !== null && (
                <circle
                  cx={toX(lastValidIndex)}
                  cy={toY(stats.latest)}
                  r={4}
                  className="mv-current-dot"
                />
              )}

              {hoverIndex !== null && (
                <g>
                  <line
                    x1={hoverX}
                    y1={MAIN_PAD.top}
                    x2={hoverX}
                    y2={MAIN_PAD.top + MAIN_INNER_H}
                    className="mv-hover-line"
                  />
                  {typeof hoverValue === 'number' && (
                    <circle cx={hoverX} cy={hoverY} r={3.5} className="mv-hover-dot" />
                  )}
                </g>
              )}

              <rect
                x={MAIN_PAD.left}
                y={MAIN_PAD.top}
                width={MAIN_INNER_W}
                height={MAIN_INNER_H}
                fill="transparent"
                onMouseMove={(event) => moveTo(event.clientX)}
                onMouseLeave={() => setHoverIndex(null)}
                onTouchStart={(event) => {
                  const touch = event.touches[0]
                  if (touch) moveTo(touch.clientX)
                }}
                onTouchMove={(event) => {
                  const touch = event.touches[0]
                  if (touch) moveTo(touch.clientX)
                }}
              />
            </svg>

            {hoverIndex !== null && (
              <div
                className="mv-tooltip"
                style={{ left: tooltipLeft, top: Math.max(8, hoverY - 40) }}
              >
                <span>{hoverDate ?? ''}</span>
                <strong>PB {fmt(hoverValue)}</strong>
                {showRef && <span>中位数 {fmt(hoverMedian)}</span>}
              </div>
            )}
          </>
        )}

        {/* 区间缩放滑块 */}
        {brushScale !== null && total > 1 && (
          <svg
            ref={brushRef}
            viewBox={`0 0 ${BRUSH_WIDTH} ${BRUSH_HEIGHT}`}
            className="mv-brush"
            role="img"
            aria-label="样本区间缩放滑块"
            onPointerMove={onBrushMove}
            onPointerUp={onBrushUp}
            onPointerLeave={onBrushUp}
          >
            {brushSegments.map((segment, index) => (
              <path key={`brush-${index}`} d={toPath(segment)} className="mv-brush-line" />
            ))}

            <rect
              x={toBrushX(start)}
              y={BRUSH_PAD.top - 6}
              width={Math.max(2, toBrushX(end) - toBrushX(start))}
              height={BRUSH_INNER_H + 12}
              className="mv-brush-window"
              onPointerDown={onHandleDown('move')}
            />

            <line
              x1={toBrushX(start)}
              y1={BRUSH_PAD.top - 6}
              x2={toBrushX(start)}
              y2={BRUSH_PAD.top + BRUSH_INNER_H + 6}
              className="mv-brush-handle"
              onPointerDown={onHandleDown('start')}
            />
            <line
              x1={toBrushX(end)}
              y1={BRUSH_PAD.top - 6}
              x2={toBrushX(end)}
              y2={BRUSH_PAD.top + BRUSH_INNER_H + 6}
              className="mv-brush-handle"
              onPointerDown={onHandleDown('end')}
            />
            <circle
              cx={toBrushX(start)}
              cy={BRUSH_PAD.top + BRUSH_INNER_H / 2}
              r={7}
              className="mv-brush-knob"
              onPointerDown={onHandleDown('start')}
            />
            <circle
              cx={toBrushX(end)}
              cy={BRUSH_PAD.top + BRUSH_INNER_H / 2}
              r={7}
              className="mv-brush-knob"
              onPointerDown={onHandleDown('end')}
            />
          </svg>
        )}
      </div>
    </div>
  )
}
