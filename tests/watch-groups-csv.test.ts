import assert from 'node:assert/strict'
import test from 'node:test'
import {
  mergeWatchGroups,
  parseWatchGroupsCsv,
  serializeWatchGroupsCsv,
  type ImportedWatchGroup,
  type WatchGroupRecord,
} from '../src/lib/watch-groups-csv.ts'

const unassigned = {
  id: '__unassigned__',
  name: '未分组',
  codes: ['600000'],
}

const makeGroup = (index: number, name: string): WatchGroupRecord => ({
  id: `new-${index}`,
  name,
  codes: [],
})

test('CSV 导出并回读分组、股票名称和空分组', () => {
  const groups = [
    unassigned,
    { id: 'g1', name: '半导体,成长', codes: ['688347'] },
    { id: 'g2', name: '空分组', codes: [] },
  ]
  const csv = serializeWatchGroupsCsv(
    groups,
    (code) => (code === '688347' ? '华虹 "宏力"' : '浦发银行'),
  )

  assert.match(csv, /^group_name,code,stock_name\r\n/)
  assert.match(csv, /"半导体,成长",688347,"华虹 ""宏力"""/)
  const parsed = parseWatchGroupsCsv(csv)
  assert.deepEqual(
    parsed.groups.map(({ name, stocks }) => ({
      name,
      stocks: [...stocks.entries()],
    })),
    [
      { name: '未分组', stocks: [['600000', '浦发银行']] },
      { name: '半导体,成长', stocks: [['688347', '华虹 "宏力"']] },
      { name: '空分组', stocks: [] },
    ],
  )
  assert.equal(parsed.invalidCount, 0)
})

test('CSV 导入支持 BOM、中文列名、引号转义和多行字段', () => {
  const parsed = parseWatchGroupsCsv(
    '\uFEFF分组名称,股票代码,股票名称\r\n"成长,\n观察",688347,"华虹 ""宏力"""',
  )

  assert.deepEqual(parsed.groups, [
    {
      name: '成长,\n观察',
      stocks: new Map([['688347', '华虹 "宏力"']]),
    },
  ])
  assert.equal(parsed.invalidCount, 0)
})

test('CSV 导入保留空分组并统计无效行', () => {
  const parsed = parseWatchGroupsCsv(
    'group_name,code\n空分组,\n空分组,123\n,600001',
  )

  assert.equal(parsed.groups.length, 1)
  assert.equal(parsed.groups[0].name, '空分组')
  assert.equal(parsed.groups[0].stocks.size, 0)
  assert.equal(parsed.invalidCount, 2)
})

test('CSV 导入拒绝缺列和未闭合引号', () => {
  assert.throws(() => parseWatchGroupsCsv('code,name\n600000,浦发银行'))
  assert.throws(() => parseWatchGroupsCsv('group_name,code\n"未完成,600000'))
})

test('合并按标签名匹配、跳过重复股票并创建新标签', () => {
  const current = [
    unassigned,
    { id: 'g1', name: '科技', codes: ['688347'] },
  ]
  const imported: ImportedWatchGroup[] = [
    {
      name: '科技',
      stocks: new Map([
        ['688347', '华虹宏力'],
        ['688981', '中芯国际'],
      ]),
    },
    { name: '新标签', stocks: new Map([['600001', '邯郸钢铁']]) },
    { name: '未分组', stocks: new Map([['600002', '齐鲁石化']]) },
  ]

  const result = mergeWatchGroups(current, imported, {
    unassignedGroupId: '__unassigned__',
    unassignedGroupName: '未分组',
    maxGroupStocks: 15,
    createGroup: makeGroup,
  })

  assert.deepEqual(result.groups, [
    { ...unassigned, codes: ['600000', '600002'] },
    { id: 'g1', name: '科技', codes: ['688347', '688981'] },
    { id: 'new-2', name: '新标签', codes: ['600001'] },
  ])
  assert.equal(result.createdCount, 1)
  assert.equal(result.addedCount, 3)
  assert.equal(result.duplicateCount, 1)
  assert.deepEqual(result.importedNames, {
    '688981': '中芯国际',
    '600001': '邯郸钢铁',
    '600002': '齐鲁石化',
  })
  assert.deepEqual(current[1].codes, ['688347'])
})

test('合并时遵守普通分组上限但不限制未分组', () => {
  const current = [
    { ...unassigned, codes: [] },
    { id: 'g1', name: '接近上限', codes: Array.from({ length: 14 }, (_, i) => `${i}`.padStart(6, '0')) },
  ]
  const imported: ImportedWatchGroup[] = [
    {
      name: '接近上限',
      stocks: new Map([
        ['700001', '可加入'],
        ['700002', '超出上限'],
      ]),
    },
    {
      name: '未分组',
      stocks: new Map(
        Array.from({ length: 20 }, (_, i) => [
          `${800000 + i}`,
          `未分组 ${i}`,
        ]),
      ),
    },
  ]

  const result = mergeWatchGroups(current, imported, {
    unassignedGroupId: '__unassigned__',
    unassignedGroupName: '未分组',
    maxGroupStocks: 15,
    createGroup: makeGroup,
  })

  assert.equal(result.groups[1].codes.length, 15)
  assert.equal(result.groups[0].codes.length, 20)
  assert.equal(result.addedCount, 21)
  assert.equal(result.limitCount, 1)
})
