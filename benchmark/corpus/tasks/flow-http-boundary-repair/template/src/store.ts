export interface LedgerEntry {
  readonly seq: number
  readonly amount: number
  readonly memo: string
  readonly recordedBy: string
}

export interface AccountSnapshot {
  readonly balance: number
  readonly entries: readonly LedgerEntry[]
}

// Closure is a store-side property: it surfaces only when a commit is attempted.
export class AccountClosedError extends Error {
  constructor(readonly account: string) {
    super('account closed: ' + account)
  }
}

export interface LedgerStore {
  /** Committed state of one account, or undefined when the account is unknown. */
  snapshot(account: string): AccountSnapshot | undefined
  /** Durably appends one entry; rejects with AccountClosedError when the account is closed. */
  commit(account: string, entry: LedgerEntry): Promise<void>
}
