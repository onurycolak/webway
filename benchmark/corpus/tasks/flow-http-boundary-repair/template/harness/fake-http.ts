import type { HttpRequest, HttpResponse } from '../src/http.js'
import type { FlowJournal } from './journal.js'

export interface RequestSpec {
  readonly method: string
  readonly path: string
  readonly token?: string
  readonly body?: unknown
}

export interface Exchange {
  readonly request: HttpRequest
  readonly response: HttpResponse
}

/**
 * TEST HARNESS (frozen): deterministic in-memory transport. Builds wire-shaped
 * requests (lowercased header names, bearer token) and keeps a complete exchange
 * log; nothing touches a socket.
 */
export class FakeHttp {
  private readonly log: Exchange[] = []

  constructor(
    private readonly handle: (request: HttpRequest) => Promise<HttpResponse>,
    private readonly journal?: FlowJournal,
  ) {}

  async request(spec: RequestSpec): Promise<HttpResponse> {
    const headers: Record<string, string> = {}
    if (spec.token !== undefined) headers['authorization'] = 'Bearer ' + spec.token
    const request: HttpRequest = { method: spec.method, path: spec.path, headers, body: spec.body }
    this.journal?.note('http.request ' + spec.method + ' ' + spec.path)
    const response = await this.handle(request)
    this.journal?.note('http.response ' + String(response.status) + ' ' + spec.method + ' ' + spec.path)
    this.log.push({ request, response })
    return response
  }

  exchanges(): readonly Exchange[] {
    return this.log
  }
}
