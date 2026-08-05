import { Result, ok, err } from '../result'
import { CODES } from '../errors'
import { splitLines, isBlank, keyValue } from '../util/text'

export interface RawConfig {
  readonly entries: ReadonlyArray<readonly [string, string]>
}

export const parseConfig = (text: string): Result<RawConfig> => {
  if (text.trim().length === 0) return err(CODES.CONFIG_EMPTY + ': config text is empty')
  const entries: Array<readonly [string, string]> = []
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (isBlank(line)) continue
    const entry = keyValue(line)
    if (entry === null) return err(CODES.CONFIG_SYNTAX + ': line ' + (index + 1) + ' is not key=value')
    entries.push(entry)
  }
  return ok({ entries })
}
