import { useMemo, useRef, useState } from 'react'

/** 日级资金流数据点（来自历史接口） */
type DailyPoint = {
  date: string
  mainNet: number
  superLargeNet: number
  smallNet: number
}

/** 分时资金流数据点（来自当日 1 分钟接口，聚合为 5 分钟） */
type IntradayPoint = {
  time: string
  mainNet: number
  superLargeNet: number
  smallNet: number
}

/** 统一的图表数据点 */
type ChartPoint = {
  label: string
  mainNet: number
  superLargeNet: number
  smallNet: number
}

type Period = '1d' | '1w' | '30d'

type Props = {
  /** 近 N 个交易日资金流序列 */
  series: DailyPoint[]
  /** 当日 5 分钟级资金流序列 */
  intradaySeries?: IntradayPoint[]
  /** 图表高度（viewBox 单位） */
  height?: number
}

const VIEW_WIDTH = 640
const PADDING = { top: 16, right: 12, bottom: 28, left: 48 }

type MetricKey = 'mainNet' | 'superLargeNet' | 'smallNet'

const METRICS: { key: MetricKey; label: string; color: string }[] = [
  { key: 'mainNet', label: '主力', color: '#f59e0b' },
  { key: 'superLargeNet', label: '超大单', color: '#60a5fa' },
  { key: 'smallNet', label: '小单(散户)', color: '#34d399' },
]

const PERIODS: { key: Period; label: string }[] = [
  { key: '1d', label: '当日' },
  { key: '1w', label: '本周' },
  { key: '30d', label: '近30日' },
]

const fmtYi = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? '—'
    : `${value > 0 ? '+' : ''}${(value / 1e8).toFixed(1)}亿`

/** 获取本周一的日期字符串（YYYY-MM-DD） */
const getWeekStart = (): string => {
  const now = new Date()
  const day = now.getDay() // 0=周日, 1=周一
  const diff = day === 0 ? 6 : day - 1
  const monday = new Date(now)
  monday.setDate(now.getDate() - diff)
  return monday.toISOString().slice(0, 10)
}

/**
 * 资金流折线图：支持「当日(5分钟) / 本周(日线) / 近30日(日线)」三种周期切换。
 * 三条线共用同一坐标系，零线居中，红涨绿跌配色与资金流面板一致。
 */
export const CapitalFlowLineChart = ({ series, intradaySeries, height = 180 }: Props) => {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [period, setPeriod] = useState<Period>('30d')

  // 根据 period 选择数据源并统一为 ChartPoint 格式
  const data = useMemo<ChartPoint[]>(() => {
    if (period === '1d') {
      return (intradaySeries ?? []).map((p) => ({
        label: p.time,
        mainNet: p.mainNet,
        superLargeNet: p.superLargeNet,
        smallNet: p.smallNet,
      }))
    }
    const daily = Array.isArray(series) ? series : []
    if (period === '1w') {
      const weekStart = getWeekStart()
      return daily
        .filter((d) => d.date >= weekStart)
        .map((d) => ({
          label: d.date.slice(5), // MM-DD
          mainNet: d.mainNet,
          superLargeNet: d.superLargeNet,
          smallNet: d.smallNet,
        }))
    }
    // 30d
    return daily.map((d) => ({
      label: d.date.slice(5),
      mainNet: d.mainNet,
      superLargeNet: d.superLargeNet,
      smallNet: d.smallNet,
    }))
  }, [period, series, intradaySeries])

  const scale = useMemo(() => {
    const values = data.flatMap((d) => [d.mainNet, d.superLargeNet, d.smallNet])
    const finite = values.filter((v) => typeof v === 'number' && Number.isFinite(v))
    if (finite.length === 0) return null
    let max = Math.max(0, ...finite)
    let min = Math.min(0, ...finite)
    if (max === min) {
      max = Math.abs(max) || 1
      min = -max
    }
    const span = max - min
    max += span * 0.08
    min -= span * 0.08
    return { min, max }
  }, [data])

  // X 轴刻度：数据点较多时按步长抽样
  const xTicks = useMemo(() => {
    if (data.length === 0) return []
    const stride = data.length > 40 ? 8 : data.length > 20 ? 5 : data.length > 10 ? 3 : 1
    const ticks: { index: number; label: string }[] = []
    data.forEach((d, i) => {
      if (i % stride === 0 || i === data.length - 1) {
        ticks.push({ index: i, label: d.label })
      }
    })
    return ticks
  }, [data])

  if (scale === null || data.length === 0) {
    const tips: Record<Period, string> = {
      '1d': '暂无当日分时资金流数据。',
      '1w': '暂无本周资金流数据。',
      '30d': '暂无资金流历史数据。',
    }
    return (
      <div className="capital-flow-line-chart">
        <PeriodSwitcher period={period} onChange={setPeriod} />
        <p className="muted" style={{ margin: '8px 0' }}>{tips[period]}</p>
      </div>
    )
  }

  const count = data.length
  const innerWidth = VIEW_WIDTH - PADDING.left - PADDING.right
  const innerHeight = height - PADDING.top - PADDING.bottom
  const toX = (index: number) =>
    PADDING.left + (count <= 1 ? 0 : (index / (count - 1)) * innerWidth)
  const toY = (value: number) =>
    PADDING.top + (1 - (value - scale.min) / (scale.max - scale.min)) * innerHeight

  const linePath = (key: MetricKey) =>
    data
      .map((d, i) => {
        const value = d[key]
        if (typeof value !== 'number' || !Number.isFinite(value)) return null
        return `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)} ${toY(value).toFixed(1)}`
      })
      .filter((p): p is string => p !== null)
      .join(' ')

  const moveTo = (clientX: number) => {
    const rect = svgRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return
    const svgX = ((clientX - rect.left) / rect.width) * VIEW_WIDTH
    const ratio = (svgX - PADDING.left) / innerWidth
    const index = Math.round(ratio * (count - 1))
    setHoverIndex(Math.min(count - 1, Math.max(0, index)))
  }

  const handleMove = (event: React.MouseEvent<SVGRectElement>) => moveTo(event.clientX)
  const handleTouch = (event: React.TouchEvent<SVGRectElement>) => {
    const touch = event.touches[0]
    if (touch) moveTo(touch.clientX)
  }

  const hover = hoverIndex === null ? null : data[hoverIndex]
  const yTicks = [scale.max, 0, scale.min]

  return (
    <div className="capital-flow-line-chart">
      <PeriodSwitcher period={period} onChange={setPeriod} />
      <svg
        ref={svgRef}
        viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
        role="img"
        aria-label="资金流趋势图"
      >
        {/* 水平网格线 + Y 轴刻度 */}
        {yTicks.map((value, i) => {
          const y = toY(value)
          return (
            <g key={i}>
              <line
                x1={PADDING.left}
                y1={y}
                x2={VIEW_WIDTH - PADDING.right}
                y2={y}
                className={value === 0 ? 'candle-grid zero-line' : 'candle-grid'}
              />
              <text x={PADDING.left - 6} y={y + 4} className="candle-axis" textAnchor="end">
                {fmtYi(value)}
              </text>
            </g>
          )
        })}

        {/* 三条折线 */}
        {METRICS.map((m) => (
          <path
            key={m.key}
            d={linePath(m.key)}
            fill="none"
            stroke={m.color}
            strokeWidth={1.8}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}

        {/* 数据点 */}
        {METRICS.map((m) =>
          data.map((d, i) => {
            const value = d[m.key]
            if (typeof value !== 'number' || !Number.isFinite(value)) return null
            return (
              <circle
                key={`${m.key}-${d.label}-${i}`}
                cx={toX(i)}
                cy={toY(value)}
                r={2}
                fill={m.color}
              />
            )
          }),
        )}

        {/* X 轴刻度 */}
        {xTicks.map((tick, i) => (
          <text
            key={`${tick.label}-${i}`}
            x={toX(tick.index)}
            y={height - 8}
            className="candle-axis"
            textAnchor="middle"
          >
            {tick.label}
          </text>
        ))}

        {/* 悬停辅助线 */}
        {hoverIndex !== null && (
          <line
            x1={toX(hoverIndex)}
            y1={PADDING.top}
            x2={toX(hoverIndex)}
            y2={PADDING.top + innerHeight}
            className="candle-hover-line"
          />
        )}

        {/* 交互热区 */}
        <rect
          x={PADDING.left}
          y={PADDING.top}
          width={innerWidth}
          height={innerHeight}
          fill="transparent"
          onMouseMove={handleMove}
          onMouseLeave={() => setHoverIndex(null)}
          onTouchStart={handleTouch}
          onTouchMove={handleTouch}
        />
      </svg>

      {/* 图例 */}
      <div style={{ display: 'flex', gap: '14px', marginTop: '4px', fontSize: '11px' }}>
        {METRICS.map((m) => (
          <span key={m.key} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <span
              style={{
                display: 'inline-block',
                width: '10px',
                height: '2px',
                background: m.color,
              }}
            />
            {m.label}
          </span>
        ))}
      </div>

      {hover && (
        <div className="candle-tooltip" style={{ position: 'static', marginTop: '6px' }}>
          <span>{hover.label}</span>
          <strong style={{ color: '#f59e0b' }}>主力 {fmtYi(hover.mainNet)}</strong>
          <strong style={{ color: '#60a5fa' }}>超大单 {fmtYi(hover.superLargeNet)}</strong>
          <strong style={{ color: '#34d399' }}>小单 {fmtYi(hover.smallNet)}</strong>
        </div>
      )}
    </div>
  )
}

/** 周期切换按钮组 */
const PeriodSwitcher = ({
  period,
  onChange,
}: {
  period: Period
  onChange: (p: Period) => void
}) => (
  <div
    style={{
      display: 'flex',
      gap: '4px',
      marginBottom: '6px',
      fontSize: '11px',
    }}
  >
    {PERIODS.map((p) => (
      <button
        key={p.key}
        type="button"
        onClick={() => onChange(p.key)}
        style={{
          padding: '2px 8px',
          borderRadius: '4px',
          border: '1px solid',
          borderColor: period === p.key ? '#f59e0b' : 'rgba(143,170,220,0.3)',
          background: period === p.key ? 'rgba(245,158,11,0.15)' : 'transparent',
          color: period === p.key ? '#f59e0b' : 'rgba(143,170,220,0.8)',
          cursor: 'pointer',
          transition: 'all 0.15s',
        }}
      >
        {p.label}
      </button>
    ))}
  </div>
)
