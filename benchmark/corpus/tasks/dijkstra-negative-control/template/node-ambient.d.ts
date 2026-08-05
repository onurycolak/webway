// Minimal ambient declarations for the node builtins this zero-dependency template uses.
declare module 'node:test' {
  function test(name: string, fn: () => void | Promise<void>): Promise<void>
  export default test
}

declare module 'node:assert/strict' {
  function strictEqual(actual: unknown, expected: unknown, message?: string | Error): void
  function deepStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void
  const assert: {
    strictEqual: typeof strictEqual
    deepStrictEqual: typeof deepStrictEqual
  }
  export default assert
}
