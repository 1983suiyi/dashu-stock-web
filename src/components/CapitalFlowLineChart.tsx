import { useMemo, useRef, useState } from 'react'

type SeriesPoint = {
  date: string
  mainNet: number
  superLargeNet: number
  smallNet: number
}

type Props = {
  series: SeriesPoint[]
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

const fmtYi = (value: number | null) =>
  value === null || !Number.isFinite(value)
    ? '—'
    : `${value > 0 ? '+' : ''}${(value / 1e8).toFixed(1)}亿`

/**
 * 资金流折线图：展示单个指数近 N 个交易日的主力 / 超大单 / 小单净流入趋势。
 * 三条线共用同一坐标系，零线居中，红涨绿跌配色与资金流面板一致。
 */
export const CapitalFlowLineChart = ({ series, height = 180 }: Props) => {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const data = useMemo(() => (Array.isArray(series) ? series : []), [series])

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
    // 上下各留 8% 边距，避免线条贴边
    max += span * 0.08
    min -= span * 0.08
    return { min, max }
  }, [data])

  // X 轴刻度：按周打点（每 5 个交易日），过密时只显示首尾
  const xTicks = useMemo(() => {
    if (data.length === 0) return []
    const stride = data.length > 20 ? 5 : data.length > 10 ? 3 : 1
    const ticks: { index: number; label: string }[] = []
    data.forEach((d, i) => {
      if (i % stride === 0 || i === data.length - 1) {
        ticks.push({ index: i, label: d.date.slice(5) })
      }
    })
    return ticks
  }, [data])

  if (scale === null || data.length === 0) {
    return <p className="muted" style={{ margin: '8px 0' }}>暂无资金流历史数据。</p>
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

  // Y 轴刻度：取 min / 0 / max 三个刻度
  const yTicks = [scale.max, 0, scale.min]

  return (
    <div className="capital-flow-line-chart">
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
                key={`${m.key}-${d.date}`}
                cx={toX(i)}
                cy={toY(value)}
                r={2}
                fill={m.color}
              />
            )
          }),
        )}

        {/* X 轴刻度 */}
        {xTicks.map((tick) => (
          <text
            key={tick.label}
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
          <span>{hover.date}</span>
          <strong style={{ color: '#f59e0b' }}>主力 {fmtYi(hover.mainNet)}</strong>
          <strong style={{ color: '#60a5fa' }}>超大单 {fmtYi(hover.superLargeNet)}</strong>
          <strong style={{ color: '#34d399' }}>小单 {fmtYi(hover.smallNet)}</strong>
        </div>
      )}
    </div>
  )
}
