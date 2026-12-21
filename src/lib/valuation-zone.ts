/**
 * PB 历史分位的高低区域判定。
 *
 * 分档阈值与图表配色保持一致：≤30% 为低位区，≥70% 为高位区，其余为中位区。
 * 判定与文案均为纯函数，便于在服务端/前端页面之间复用并单独测试。
 */
export type ValuationZone = 'low' | 'mid' | 'high' | 'unknown'

/** 低位区上界（分位 ≤ 该值视为历史低位） */
export const VALUATION_LOW_MAX = 30
/** 高位区下界（分位 ≥ 该值视为历史高位） */
export const VALUATION_HIGH_MIN = 70

/**
 * 把历史分位映射为高低区域。
 * 缺失或非法数值一律归入 unknown，避免误报提醒。
 */
export const classifyValuationZone = (
  percentile: number | null | undefined,
): ValuationZone => {
  if (
    percentile === null ||
    percentile === undefined ||
    !Number.isFinite(percentile)
  ) {
    return 'unknown'
  }
  if (percentile <= VALUATION_LOW_MAX) return 'low'
  if (percentile >= VALUATION_HIGH_MIN) return 'high'
  return 'mid'
}

export type ValuationZoneCopy = {
  /** 提醒标题 */
  title: string
  /** 提醒正文（含分位与操作建议） */
  hint: string
}

/**
 * 生成区域提醒文案。
 * @param zone 区域判定结果
 * @param subject 描述对象，如「全市场」「该股」「该行业」
 * @param percentile 历史分位（0~100），用于正文展示
 */
export const describeValuationZone = (
  zone: ValuationZone,
  subject: string,
  percentile: number | null,
): ValuationZoneCopy => {
  const p =
    percentile === null || !Number.isFinite(percentile)
      ? '—'
      : `${percentile.toFixed(1)}%`

  switch (zone) {
    case 'low':
      return {
        title: 'PB 进入历史低位区',
        hint: `${subject} PB 分位 ${p}，低于历史 ${VALUATION_LOW_MAX}% 分位。低位区通常是长期布局窗口，可逢低分批配置；但低估值可能持续较长时间，需结合基本面。`,
      }
    case 'high':
      return {
        title: 'PB 进入历史高位区',
        hint: `${subject} PB 分位 ${p}，高于历史 ${VALUATION_HIGH_MIN}% 分位。高位区性价比偏低，建议控制仓位、避免追高，可考虑分批止盈。`,
      }
    case 'mid':
      return {
        title: 'PB 位于历史中位区',
        hint: `${subject} PB 分位 ${p}，处于 ${VALUATION_LOW_MAX}%~${VALUATION_HIGH_MIN}% 区间，估值适中，可按既定计划执行，无需特别操作。`,
      }
    default:
      return {
        title: 'PB 分位数据不足',
        hint: '暂无足够历史数据判断高低区，可稍后重试或切换样本区间。',
      }
  }
}
