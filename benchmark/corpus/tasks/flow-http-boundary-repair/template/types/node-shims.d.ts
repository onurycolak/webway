// Minimal ambient declarations so this zero-dependency template compiles without @types/node.
declare module 'node:test' {
  export interface TestContext {
    diagnostic(message: string): void
  }
  export function test(name: string, fn: (t: TestContext) => void | Promise<void>): Promise<void>
}

declare module 'node:assert/strict' {
  interface StrictAssert {
    (value: unknown, message?: string): void
    equal(actual: unknown, expected: unknown, message?: string): void
    deepEqual(actual: unknown, expected: unknown, message?: string): void
    ok(value: unknown, message?: string): void
    fail(message?: string): void
    rejects(block: Promise<unknown> | (() => Promise<unknown>), message?: string): Promise<void>
    throws(block: () => unknown, message?: string): void
  }
  const assert: StrictAssert
  export default assert
}
