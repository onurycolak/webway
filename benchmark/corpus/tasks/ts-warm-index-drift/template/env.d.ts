// Minimal ambient declarations for the Node builtins this project uses.
// The project has zero dependencies, so these replace @types/node.

declare module 'node:test' {
  export function test(name: string, fn: () => void | Promise<void>): void
}

declare module 'node:assert/strict' {
  interface StrictAssert {
    ok(value: unknown, message?: string): void
    strictEqual(actual: unknown, expected: unknown, message?: string): void
    notStrictEqual(actual: unknown, expected: unknown, message?: string): void
    deepStrictEqual(actual: unknown, expected: unknown, message?: string): void
    fail(message?: string): void
    throws(block: () => unknown, message?: string): void
  }
  const assert: StrictAssert
  export default assert
}
