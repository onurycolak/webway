import type { Principal } from './http.js'
import type { LedgerEntry, LedgerStore } from './store.js'
import type { WebhookSink } from './webhook.js'

export class InvalidAmountError extends Error {}

export class UnknownAccountError extends Error {
  constructor(readonly account: string) {
    super('unknown account: ' + account)
  }
}

export interface AppendResult {
  readonly seq: number
  readonly balance: number
}

const readAmount = (body: unknown): number => {
  if (typeof body !== 'object' || body === null) throw new InvalidAmountError('entry body must be an object')
  const amount = (body as { readonly amount?: unknown }).amount
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount === 0) {
    throw new InvalidAmountError('amount must be a nonzero integer')
  }
  return amount
}

const readMemo = (body: unknown): string => {
  const memo = (body as { readonly memo?: unknown }).memo
  return typeof memo === 'string' ? memo : ''
}

/** Ledger business logic: validates entries, writes them to the store, announces them on the webhook sink. */
export class LedgerService {
  constructor(
    private readonly store: LedgerStore,
    private readonly webhooks: WebhookSink,
  ) {}

  async appendEntry(account: string, principal: Principal, body: unknown): Promise<AppendResult> {
    const amount = readAmount(body)
    const memo = readMemo(body)
    const snapshot = this.store.snapshot(account)
    if (snapshot === undefined) throw new UnknownAccountError(account)
    const seq = snapshot.entries.length + 1
    const balance = snapshot.balance + amount
    const entry: LedgerEntry = { seq, amount, memo, recordedBy: principal.id }
    // Webhooks announce committed state: the store must accept the entry before anyone is told.
    await this.store.commit(account, entry)
    await this.webhooks.deliver({ kind: 'entry.recorded', account, seq, amount, balance })
    return { seq, balance }
  }

  getBalance(account: string): { account: string; balance: number } | undefined {
    const snapshot = this.store.snapshot(account)
    if (snapshot === undefined) return undefined
    return { account, balance: snapshot.balance }
  }
}
