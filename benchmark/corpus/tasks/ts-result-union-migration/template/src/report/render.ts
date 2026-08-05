import { Result } from '../result'
import { PipelineSummary } from '../pipeline/run'

export const renderSummary = (result: Result<PipelineSummary>): string =>
  result.ok
    ? 'OK: wrote ' + result.value.written + ' fields, audited ' + result.value.audited
    : 'FAILED: ' + result.error
