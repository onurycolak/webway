export const splitLines = (text: string): string[] =>
  text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))

export const isBlank = (line: string): boolean => line.trim().length === 0

export const keyValue = (line: string): readonly [string, string] | null => {
  const separator = line.indexOf('=')
  if (separator <= 0) return null
  const key = line.slice(0, separator).trim()
  if (key.length === 0) return null
  return [key, line.slice(separator + 1)]
}
