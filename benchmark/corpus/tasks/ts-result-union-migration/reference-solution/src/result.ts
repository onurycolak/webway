export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure'; readonly error: string; readonly retryable: boolean }

export const success = <T>(value: T): Outcome<T> => ({ kind: 'success', value })

export const failure = <T = never>(message: string, retryable: boolean): Outcome<T> => ({
  kind: 'failure',
  error: message,
  retryable,
})

export const isSuccess = <T>(
  outcome: Outcome<T>,
): outcome is { readonly kind: 'success'; readonly value: T } => outcome.kind === 'success'

export const isFailure = <T>(
  outcome: Outcome<T>,
): outcome is { readonly kind: 'failure'; readonly error: string; readonly retryable: boolean } =>
  outcome.kind === 'failure'

export const unwrapOr = <T>(outcome: Outcome<T>, fallback: T): T =>
  outcome.kind === 'success' ? outcome.value : fallback
