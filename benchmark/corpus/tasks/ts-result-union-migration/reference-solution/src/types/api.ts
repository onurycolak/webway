import type { Outcome } from '../result'
import type { RawConfig } from '../config/parse'
import type { PipelineSummary } from '../pipeline/run'

export type ParseOutcome = Outcome<RawConfig>

export type PipelineOutcome = Outcome<PipelineSummary>

export type Loader = (source: string) => Outcome<RawConfig>
