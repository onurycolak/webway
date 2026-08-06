import type { Handler } from '../http.js'
import { AccountClosedError } from '../store.js'
import { InvalidAmountError, LedgerService, UnknownAccountError } from '../service.js'

/** Translates append outcomes into the documented status contract. */
export const makeAppendEntryHandler = (service: LedgerService): Handler => async (ctx) => {
  const principal = ctx.principal
  if (principal === undefined) return { status: 401, body: { error: 'unauthorized' } }
  try {
    const result = await service.appendEntry(ctx.params['account'], principal, ctx.body)
    return { status: 201, body: result }
  } catch (error) {
    if (error instanceof InvalidAmountError) return { status: 422, body: { error: 'invalid_amount' } }
    if (error instanceof UnknownAccountError) return { status: 404, body: { error: 'unknown_account' } }
    if (error instanceof AccountClosedError) return { status: 409, body: { error: 'account_closed' } }
    throw error
  }
}
