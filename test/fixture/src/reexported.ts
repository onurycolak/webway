// viaBarrel is consumed ONLY through barrel.ts's named re-export — that uses edge is what keeps it alive.
export function viaBarrel(): number {
  return 4
}
