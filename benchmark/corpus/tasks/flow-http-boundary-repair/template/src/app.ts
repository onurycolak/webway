import type { Handler, HttpRequest, HttpResponse } from './http.js'
import { authenticate, authorize, type TokenDirectory } from './auth.js'
import { Router } from './router.js'
import { routes } from './routes.js'
import { LedgerService } from './service.js'
import type { LedgerStore } from './store.js'
import type { WebhookSink } from './webhook.js'
import { makeAppendEntryHandler } from './handlers/append-entry.js'
import { makeGetBalanceHandler } from './handlers/get-balance.js'
import { reopenAccountHandler } from './handlers/reopen-account.js'

export interface AppDeps {
  readonly store: LedgerStore
  readonly webhooks: WebhookSink
  readonly tokens: TokenDirectory
}

export interface App {
  readonly router: Router
  readonly service: LedgerService
  handle(request: HttpRequest): Promise<HttpResponse>
}

/** Wires the frozen route table, auth middleware, ledger service, store, and webhook sink into one gateway. */
export const buildApp = (deps: AppDeps): App => {
  const service = new LedgerService(deps.store, deps.webhooks)
  const handlers: Readonly<Record<string, Handler | undefined>> = {
    'append-entry': makeAppendEntryHandler(service),
    'get-balance': makeGetBalanceHandler(service),
    'reopen-account': reopenAccountHandler,
  }
  const router = new Router()
  router.use(authenticate(deps.tokens))
  router.use(authorize())
  for (const entry of routes) {
    const handler = handlers[entry.handler]
    if (handler === undefined) throw new Error('unmapped handler id: ' + entry.handler)
    router.register(entry, handler)
  }
  return { router, service, handle: (request) => router.dispatch(request) }
}
