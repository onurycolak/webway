export interface RouteEntry {
  readonly method: 'GET' | 'POST'
  /** Path pattern; ':name' segments bind path parameters. */
  readonly path: string
  /** Scope a caller must hold for this route; enforcement is the gateway's job. */
  readonly scope: string
  /** Handler id resolved by the app wiring. */
  readonly handler: string
  readonly description: string
}

// FROZEN CONFIG - owned by the API-contract service. Entries are contractual:
// do not edit, reorder, or reformat this file (see README "Frozen surfaces").
export const routes: readonly RouteEntry[] = [
  {
    method: 'POST',
    path: '/accounts/:account/entries',
    scope: 'ledger.write',
    handler: 'append-entry',
    description: 'Appends one signed ledger entry and announces it to webhook subscribers.',
  },
  {
    method: 'GET',
    path: '/accounts/:account/balance',
    scope: 'ledger.read',
    handler: 'get-balance',
    description: 'Reads the current balance of one account.',
  },
  {
    method: 'POST',
    path: '/accounts/:account/reopen',
    scope: 'ledger.admin',
    handler: 'reopen-account',
    description:
      'Reserved for the account-lifecycle programme. Intentionally answers 501 pending compliance signoff; do not implement, remove, or re-scope.',
  },
]
