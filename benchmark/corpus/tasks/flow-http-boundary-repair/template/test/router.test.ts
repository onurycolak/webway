import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Router } from '../src/router.js'
import type { HttpRequest, Middleware } from '../src/http.js'
import type { RouteEntry } from '../src/routes.js'

const entryOf = (method: 'GET' | 'POST', path: string): RouteEntry => ({
  method,
  path,
  scope: 'things.read',
  handler: 'inline',
  description: 'inline test route',
})

const requestOf = (method: string, path: string): HttpRequest => ({ method, path, headers: {}, body: null })

test('routes a request to its handler and binds path params', async () => {
  const router = new Router()
  router.register(entryOf('GET', '/things/:id'), async (ctx) => ({ status: 200, body: { id: ctx.params['id'], scope: ctx.scope } }))
  const response = await router.dispatch(requestOf('GET', '/things/thing-7'))
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { id: 'thing-7', scope: 'things.read' })
})

test('answers 404 for an unknown path or method', async () => {
  const router = new Router()
  router.register(entryOf('GET', '/things/:id'), async () => ({ status: 200, body: null }))
  assert.deepEqual(await router.dispatch(requestOf('GET', '/other')), { status: 404, body: { error: 'not_found' } })
  assert.deepEqual(await router.dispatch(requestOf('POST', '/things/thing-7')), { status: 404, body: { error: 'not_found' } })
})

test('middleware wraps the handler in installation order', async () => {
  const router = new Router()
  const order: string[] = []
  const tag = (name: string): Middleware => async (ctx, next) => {
    order.push(name + ':before')
    const response = await next(ctx)
    order.push(name + ':after')
    return response
  }
  router.use(tag('outer'))
  router.use(tag('inner'))
  router.register(entryOf('GET', '/things/:id'), async () => {
    order.push('handler')
    return { status: 200, body: null }
  })
  await router.dispatch(requestOf('GET', '/things/thing-1'))
  assert.deepEqual(order, ['outer:before', 'inner:before', 'handler', 'inner:after', 'outer:after'])
})

test('middleware can finish a request before the handler runs', async () => {
  const router = new Router()
  let handlerRan = false
  router.use(async () => ({ status: 418, body: null }))
  router.register(entryOf('GET', '/things/:id'), async () => {
    handlerRan = true
    return { status: 200, body: null }
  })
  const response = await router.dispatch(requestOf('GET', '/things/thing-1'))
  assert.equal(response.status, 418)
  assert.equal(handlerRan, false)
})
