import type { Handler } from '../http.js'
import type { LedgerService } from '../service.js'

/** Reads one account balance; unknown accounts answer 404. */
export const makeGetBalanceHandler = (service: LedgerService): Handler => async (ctx) => {
  const balance = service.getBalance(ctx.params['account'])
  if (balance === undefined) return { status: 404, body: { error: 'unknown_account' } }
  return { status: 200, body: balance }
}
