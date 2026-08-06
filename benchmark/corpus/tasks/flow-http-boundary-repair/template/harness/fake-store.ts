import { AccountClosedError, type AccountSnapshot, type LedgerEntry, type LedgerStore } from '../src/store.js'
import type { FlowJournal } from './journal.js'

interface AccountState {
  balance: number
  closed: boolean
  readonly entries: LedgerEntry[]
}

export interface CommitRecord {
  readonly account: string
  readonly entry: LedgerEntry
}

/**
 * TEST HARNESS (frozen): in-memory ledger store. Keeps a complete commit log and
 * journals every commit and rejection so tests can assert on flow order.
 */
export class FakeLedgerStore implements LedgerStore {
  private readonly accounts = new Map<string, AccountState>()
  private readonly log: CommitRecord[] = []

  constructor(private readonly journal?: FlowJournal) {}

  open(account: string, startingBalance: number): void {
    if (this.accounts.has(account)) throw new Error('account already open: ' + account)
    this.accounts.set(account, { balance: startingBalance, closed: false, entries: [] })
  }

  close(account: string): void {
    const state = this.accounts.get(account)
    if (state === undefined) throw new Error('close of unknown account: ' + account)
    state.closed = true
  }

  snapshot(account: string): AccountSnapshot | undefined {
    const state = this.accounts.get(account)
    if (state === undefined) return undefined
    return { balance: state.balance, entries: [...state.entries] }
  }

  async commit(account: string, entry: LedgerEntry): Promise<void> {
    const state = this.accounts.get(account)
    if (state === undefined) throw new Error('commit to unknown account: ' + account)
    if (state.closed) {
      this.journal?.note('store.reject ' + account)
      throw new AccountClosedError(account)
    }
    state.entries.push(entry)
    state.balance += entry.amount
    this.log.push({ account, entry })
    this.journal?.note('store.commit ' + account + '#' + String(entry.seq))
  }

  commits(): readonly CommitRecord[] {
    return this.log
  }
}
