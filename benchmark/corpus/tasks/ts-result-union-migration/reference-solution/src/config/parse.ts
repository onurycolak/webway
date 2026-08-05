import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'
import { splitLines, isBlank, keyValue } from '../util/text'

export interface RawConfig {
  readonly entries: ReadonlyArray<readonly [string, string]>
}

export const parseConfig = (text: string): Outcome<RawConfig> => {
  if (text.trim().length === 0) return failure(CODES.CONFIG_EMPTY + ': config text is empty', false)
  const entries: Array<readonly [string, string]> = []
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (isBlank(line)) continue
    const entry = keyValue(line)
    if (entry === null) {
      return failure(CODES.CONFIG_SYNTAX + ': line ' + (index + 1) + ' is not key=value', false)
    }
    entries.push(entry)
  }
  return success({ entries })
}
