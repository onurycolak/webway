import type { Result } from '../result'
import type { RawConfig } from '../config/parse'
import type { PipelineSummary } from '../pipeline/run'

export type ParseOutcome = Result<RawConfig>

export type PipelineOutcome = Result<PipelineSummary>

export type Loader = (source: string) => Result<RawConfig>
