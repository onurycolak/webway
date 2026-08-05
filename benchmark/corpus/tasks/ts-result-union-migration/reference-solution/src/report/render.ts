import { Outcome } from '../result'
import { PipelineSummary } from '../pipeline/run'

export const renderSummary = (outcome: Outcome<PipelineSummary>): string =>
  outcome.kind === 'success'
    ? 'OK: wrote ' + outcome.value.written + ' fields, audited ' + outcome.value.audited
    : 'FAILED(retryable=' + String(outcome.retryable) + '): ' + outcome.error
