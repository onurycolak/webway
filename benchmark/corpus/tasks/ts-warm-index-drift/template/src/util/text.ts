export const padCell = (text: string, width: number): string =>
  text.length >= width ? text : text + ' '.repeat(width - text.length)

export const formatMs = (elapsedMs: number): string => String(elapsedMs) + 'ms'
