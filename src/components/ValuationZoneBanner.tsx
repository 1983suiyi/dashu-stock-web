import { classifyValuationZone, describeValuationZone } from '../lib/valuation-zone'

type Props = {
  /** 历史分位（0~100），缺失时降级为「数据不足」 */
  percentile: number | null
  /** 描述对象，如「全市场」「该股」「该行业」 */
  subject: string
}

/**
 * PB 历史分位的高低区域提醒横幅。
 * 常驻显示，按低位 / 中位 / 高位分别着色，进入页面即可看到当前位置与操作建议。
 */
export const ValuationZoneBanner = ({ percentile, subject }: Props) => {
  const zone = classifyValuationZone(percentile)
  const { title, hint } = describeValuationZone(zone, subject, percentile)

  return (
    <div className={`vz-banner ${zone}`} role="status">
      <span className="vz-dot" aria-hidden="true" />
      <div className="vz-body">
        <strong>{title}</strong>
        <span>{hint}</span>
      </div>
    </div>
  )
}
