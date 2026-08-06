import type { Handler, HttpRequest, HttpResponse, Middleware, RouteContext } from './http.js'
import type { RouteEntry } from './routes.js'

interface Registered {
  readonly entry: RouteEntry
  readonly handler: Handler
}

const NOT_FOUND: HttpResponse = { status: 404, body: { error: 'not_found' } }

const matchPath = (pattern: string, path: string): Record<string, string> | null => {
  const patternParts = pattern.split('/').filter((part) => part.length > 0)
  const pathParts = path.split('/').filter((part) => part.length > 0)
  if (patternParts.length !== pathParts.length) return null
  const params: Record<string, string> = {}
  for (let index = 0; index < patternParts.length; index++) {
    const patternPart = patternParts[index]
    if (patternPart.startsWith(':')) params[patternPart.slice(1)] = pathParts[index]
    else if (patternPart !== pathParts[index]) return null
  }
  return params
}

/** Matches requests against registered routes and runs the middleware chain around each handler. */
export class Router {
  private readonly middlewares: Middleware[] = []
  private readonly registered: Registered[] = []

  use(middleware: Middleware): void {
    this.middlewares.push(middleware)
  }

  register(entry: RouteEntry, handler: Handler): void {
    const duplicate = this.registered.some((existing) => existing.entry.method === entry.method && existing.entry.path === entry.path)
    if (duplicate) throw new Error('duplicate route registration: ' + entry.method + ' ' + entry.path)
    this.registered.push({ entry, handler })
  }

  async dispatch(request: HttpRequest): Promise<HttpResponse> {
    for (const { entry, handler } of this.registered) {
      if (entry.method !== request.method) continue
      const params = matchPath(entry.path, request.path)
      if (params === null) continue
      const ctx: RouteContext = {
        method: request.method,
        path: request.path,
        headers: request.headers,
        body: request.body,
        params,
        scope: entry.scope,
      }
      // composed right-to-left so the first-installed middleware sees the request first
      let invoke: Handler = handler
      for (let index = this.middlewares.length - 1; index >= 0; index--) {
        const middleware = this.middlewares[index]
        const next = invoke
        invoke = (inner) => middleware(inner, next)
      }
      return invoke(ctx)
    }
    return NOT_FOUND
  }
}
