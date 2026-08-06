export interface WebhookEvent {
  readonly kind: 'entry.recorded'
  readonly account: string
  readonly seq: number
  readonly amount: number
  readonly balance: number
}

/** Outbound announcement channel; deliveries are observable by external partners. */
export interface WebhookSink {
  deliver(event: WebhookEvent): Promise<void>
}
