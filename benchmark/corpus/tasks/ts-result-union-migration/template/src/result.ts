export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

export const ok = <T>(value: T): Result<T> => ({ ok: true, value })

export const err = <T = never>(message: string): Result<T> => ({ ok: false, error: message })

export const isOk = <T>(result: Result<T>): result is { readonly ok: true; readonly value: T } => result.ok

export const isErr = <T>(result: Result<T>): result is { readonly ok: false; readonly error: string } => !result.ok

export const unwrapOr = <T>(result: Result<T>, fallback: T): T => (result.ok ? result.value : fallback)
