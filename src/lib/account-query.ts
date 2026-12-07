import type { AccountRecord } from '../types'

export type AccountListFilter = 'active' | 'ready' | 'attention' | 'archived'

export function summarizeAccounts(accounts: AccountRecord[]) {
  let activeCount = 0
  let readyCount = 0
  let attentionCount = 0
  let archivedCount = 0
  for (const account of accounts) {
    if (account.status === 'archived') archivedCount += 1
    else activeCount += 1
    if (account.status === 'ready') readyCount += 1
    if (account.status === 'expired' || account.status === 'error') attentionCount += 1
  }
  return { activeCount, readyCount, attentionCount, archivedCount }
}

export function buildAccountSearchIndex(accounts: AccountRecord[]) {
  return new Map(accounts.map((account) => [
    account.id,
    [
      account.email,
      account.displayName,
      account.group,
      account.note,
      account.accountInfo?.name,
      account.accountInfo?.accountId,
    ].filter(Boolean).join('\n').toLowerCase(),
  ]))
}

export function filterAccountRecords(
  accounts: AccountRecord[],
  searchIndex: Map<string, string>,
  query: string,
  filter: AccountListFilter,
  group: string,
) {
  const normalizedQuery = query.trim().toLowerCase()
  return accounts.filter((account) => {
    const matchesSearch = !normalizedQuery || Boolean(searchIndex.get(account.id)?.includes(normalizedQuery))
    const matchesFilter = (filter === 'active' && account.status !== 'archived') ||
      (filter === 'ready' && account.status === 'ready') ||
      (filter === 'attention' && (account.status === 'expired' || account.status === 'error')) ||
      (filter === 'archived' && account.status === 'archived')
    const matchesGroup = group === 'all' || account.group === group
    return matchesSearch && matchesFilter && matchesGroup
  })
}

export function paginateAccounts(accounts: AccountRecord[], page: number, pageSize: number) {
  const totalPages = Math.max(1, Math.ceil(accounts.length / pageSize))
  const currentPage = Math.min(Math.max(1, page), totalPages)
  const start = (currentPage - 1) * pageSize
  return {
    currentPage,
    totalPages,
    start,
    items: accounts.slice(start, start + pageSize),
  }
}
