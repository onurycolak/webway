export interface HttpRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
}

export interface HttpResponse {
  readonly status: number
  readonly body: unknown
}

export interface Principal {
  readonly id: string
  readonly scopes: readonly string[]
}

/** One matched request as the middleware and handler chain sees it. */
export interface RouteContext {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
  readonly params: Readonly<Record<string, string>>
  /** Scope the matched route declares in the frozen route table. */
  readonly scope: string
  readonly principal?: Principal
}

export type Handler = (ctx: RouteContext) => Promise<HttpResponse>
export type Middleware = (ctx: RouteContext, next: Handler) => Promise<HttpResponse>

// Header names are stored lowercased; an absent header reads as undefined at runtime.
export const headerOf = (ctx: { readonly headers: Readonly<Record<string, string>> }, name: string): string | undefined => ctx.headers[name]
