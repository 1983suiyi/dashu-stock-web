import { toCsv, type CsvCell } from './csv.ts'

export type WatchGroupRecord = {
  id: string
  name: string
  codes: string[]
}

export type ImportedWatchGroup = {
  name: string
  stocks: Map<string, string>
}

export type ParsedWatchGroups = {
  groups: ImportedWatchGroup[]
  invalidCount: number
}

export type WatchGroupMergeResult<T extends WatchGroupRecord> = {
  groups: T[]
  importedNames: Record<string, string>
  createdCount: number
  addedCount: number
  duplicateCount: number
  limitCount: number
}

const parseCsvRecords = (text: string) => {
  const input = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    if (char === '"') {
      if (inQuotes && input[index + 1] === '"') {
        cell += '"'
        index += 1
      } else {
        inQuotes = !inQuotes
      }
    } else if (!inQuotes && char === ',') {
      row.push(cell)
      cell = ''
    } else if (!inQuotes && (char === '\n' || char === '\r')) {
      row.push(cell)
      if (row.some((value) => value.trim())) rows.push(row)
      row = []
      cell = ''
      if (char === '\r' && input[index + 1] === '\n') index += 1
    } else {
      cell += char
    }
  }

  if (inQuotes) throw new Error('CSV 中存在未闭合的引号。')
  row.push(cell)
  if (row.some((value) => value.trim())) rows.push(row)
  return rows
}

const findColumn = (headers: string[], aliases: string[]) =>
  headers.findIndex((header) => aliases.includes(header.trim().toLowerCase()))

export const parseWatchGroupsCsv = (text: string): ParsedWatchGroups => {
  const rows = parseCsvRecords(text)
  if (rows.length < 2) throw new Error('CSV 没有分组数据。')

  const headers = rows[0]
  const groupColumn = findColumn(headers, [
    'group_name',
    'group',
    '分组',
    '分组名称',
    '标签',
    '标签名称',
  ])
  const codeColumn = findColumn(headers, [
    'code',
    'stock_code',
    '股票代码',
    '代码',
  ])
  const nameColumn = findColumn(headers, [
    'stock_name',
    'name',
    '股票名称',
    '名称',
  ])
  if (groupColumn < 0 || codeColumn < 0) {
    throw new Error(
      '表头必须包含 group_name 和 code（也支持“分组名称”和“股票代码”）。',
    )
  }

  const groups = new Map<string, ImportedWatchGroup>()
  let invalidCount = 0
  for (const row of rows.slice(1)) {
    const name = (row[groupColumn] ?? '').trim()
    const rawCode = (row[codeColumn] ?? '').trim()
    if (!name) {
      invalidCount += 1
      continue
    }

    const key = name.toLocaleLowerCase()
    if (!groups.has(key)) groups.set(key, { name, stocks: new Map() })
    if (!rawCode) continue
    if (!/^(?:\d{6}|BK\d{4})$/i.test(rawCode)) {
      invalidCount += 1
      continue
    }
    const code = /^BK\d{4}$/i.test(rawCode) ? rawCode.toUpperCase() : rawCode
    const stockName = nameColumn >= 0 ? (row[nameColumn] ?? '').trim() : ''
    groups.get(key)?.stocks.set(code, stockName)
  }
  if (groups.size === 0) throw new Error('没有找到有效的分组名称。')

  return { groups: [...groups.values()], invalidCount }
}

export const serializeWatchGroupsCsv = (
  groups: WatchGroupRecord[],
  nameForCode: (code: string) => string,
) => {
  const rows: CsvCell[][] = groups.flatMap((group) =>
    group.codes.length
      ? group.codes.map((code) => [group.name, code, nameForCode(code)])
      : [[group.name, '', '']],
  )
  return toCsv(['group_name', 'code', 'stock_name'], rows)
}

export const mergeWatchGroups = <T extends WatchGroupRecord>(
  currentGroups: T[],
  importedGroups: ImportedWatchGroup[],
  options: {
    unassignedGroupId: string
    unassignedGroupName: string
    maxGroupStocks: number
    createGroup: (index: number, name: string) => T
  },
): WatchGroupMergeResult<T> => {
  const groups = currentGroups.map((group) => ({
    ...group,
    codes: [...group.codes],
  }))
  const importedNames: Record<string, string> = {}
  let createdCount = 0
  let addedCount = 0
  let duplicateCount = 0
  let limitCount = 0

  for (const { name, stocks } of importedGroups) {
    let target =
      name === options.unassignedGroupName
        ? groups.find((group) => group.id === options.unassignedGroupId)
        : groups.find(
            (group) =>
              group.id !== options.unassignedGroupId &&
              group.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase(),
          )
    if (!target && name === options.unassignedGroupName) {
      throw new Error('当前分组中缺少固定的未分组标签。')
    }
    if (!target) {
      target = options.createGroup(
        groups.filter((group) => group.id !== options.unassignedGroupId).length +
          1,
        name,
      )
      groups.push(target)
      createdCount += 1
    }

    for (const [code, stockName] of stocks) {
      if (
        target.codes.includes(code) ||
        groups.some(
          (group) =>
            group.id !== target?.id && group.codes.includes(code),
        )
      ) {
        duplicateCount += 1
        continue
      }
      if (
        target.id !== options.unassignedGroupId &&
        target.codes.length >= options.maxGroupStocks
      ) {
        limitCount += 1
        continue
      }
      target.codes.push(code)
      if (stockName) importedNames[code] = stockName
      addedCount += 1
    }
  }

  return {
    groups,
    importedNames,
    createdCount,
    addedCount,
    duplicateCount,
    limitCount,
  }
}
