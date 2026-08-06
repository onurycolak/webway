import type { WebhookEvent, WebhookSink } from '../src/webhook.js'
import type { FlowJournal } from './journal.js'

/**
 * TEST HARNESS (frozen): records outbound webhook deliveries in order; nothing
 * leaves the process.
 */
export class FakeWebhookSink implements WebhookSink {
  private readonly sent: WebhookEvent[] = []

  constructor(private readonly journal?: FlowJournal) {}

  async deliver(event: WebhookEvent): Promise<void> {
    this.sent.push(event)
    this.journal?.note('webhook.deliver ' + event.kind + ' ' + event.account + '#' + String(event.seq))
  }

  deliveries(): readonly WebhookEvent[] {
    return this.sent
  }
}
