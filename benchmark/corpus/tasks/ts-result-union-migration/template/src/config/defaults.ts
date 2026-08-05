export const DEFAULT_REPLICAS = 1

// Appends the replicas default when the parsed entries never mention it.
export const withDefaults = (
  entries: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<readonly [string, string]> => {
  const hasReplicas = entries.some(([key]) => key.trim().toLowerCase() === 'replicas')
  if (hasReplicas) return entries
  return [...entries, ['replicas', String(DEFAULT_REPLICAS)] as const]
}
