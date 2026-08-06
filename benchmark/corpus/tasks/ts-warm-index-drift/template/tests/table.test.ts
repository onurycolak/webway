import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderTable } from '../src/report/table'

test('renders a padded row per event between header and footer', () => {
  assert.strictEqual(renderTable(['api/users 200 12', 'api/cart 404 3']), [
    'route       status  ms',
    'api/users   200 2xx 12ms',
    'api/cart    404 4xx 3ms',
    'dropped 0',
  ].join('\n'))
})

test('counts rejected lines in the dropped footer', () => {
  const rendered = renderTable(['api/users 200 12', 'broken line', 'api/ping abc 1'])
  assert.strictEqual(rendered.split('\n').at(-1), 'dropped 2')
})

test('renders only header and footer for empty input', () => {
  assert.strictEqual(renderTable([]), 'route       status  ms\ndropped 0')
})

test('renders the status class column', () => {
  assert.strictEqual(renderTable(['api/login 503 40']).split('\n')[1], 'api/login   503 5xx 40ms')
})
