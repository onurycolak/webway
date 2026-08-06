/**
 * TEST HARNESS (frozen): ordered record of flow checkpoints. Only the fakes write
 * to it, so step order is trustworthy evidence of what the service actually did.
 */
export class FlowJournal {
  private readonly noted: string[] = []

  note(step: string): void {
    this.noted.push(step)
  }

  steps(): readonly string[] {
    return this.noted
  }
}
