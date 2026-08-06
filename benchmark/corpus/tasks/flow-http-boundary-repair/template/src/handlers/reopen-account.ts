import type { Handler } from '../http.js'

/** Reserved account-lifecycle endpoint: intentionally unimplemented pending compliance signoff. */
export const reopenAccountHandler: Handler = async () => ({ status: 501, body: { error: 'not_implemented' } })
