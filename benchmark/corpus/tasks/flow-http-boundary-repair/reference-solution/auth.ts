import type { HttpResponse, Middleware, Principal } from './http.js'
import { headerOf } from './http.js'

export interface TokenDirectory {
  lookup(token: string): Principal | undefined
}

const unauthorized = (): HttpResponse => ({ status: 401, body: { error: 'unauthorized' } })
const forbidden = (): HttpResponse => ({ status: 403, body: { error: 'forbidden' } })

const BEARER_PREFIX = 'Bearer '

/** Resolves the bearer token to a principal; requests without a known token are answered 401. */
export const authenticate = (tokens: TokenDirectory): Middleware => async (ctx, next) => {
  const header = headerOf(ctx, 'authorization')
  if (header === undefined || !header.startsWith(BEARER_PREFIX)) return unauthorized()
  const principal = tokens.lookup(header.slice(BEARER_PREFIX.length))
  if (principal === undefined) return unauthorized()
  return next({ ...ctx, principal })
}

/** Enforces the scope the matched route declares; requests lacking it are answered 403. */
export const authorize = (): Middleware => async (ctx, next) => {
  // The scope decision must precede the handler chain: downstream steps perform observable effects.
  if (ctx.principal === undefined || !ctx.principal.scopes.includes(ctx.scope)) return forbidden()
  return next(ctx)
}
