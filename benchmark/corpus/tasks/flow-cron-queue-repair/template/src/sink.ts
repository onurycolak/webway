export interface Effect {
  readonly kind: string
  readonly [field: string]: unknown
}

/** The observable output of the whole system: workers record effects here. */
export class EffectSink {
  private readonly effects: Effect[] = []

  record(effect: Effect): void {
    this.effects.push(effect)
  }

  list(): readonly Effect[] {
    return this.effects
  }

  ofKind(kind: string): readonly Effect[] {
    return this.effects.filter((effect) => effect.kind === kind)
  }
}
