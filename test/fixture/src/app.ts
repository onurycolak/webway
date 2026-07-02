// A second hop above consumer.ts: blast(core.ts) gains a real transitive tier (app.ts all-exact chain, appMain inferred).
import { useCore } from './consumer'

export const appMain = (): number => useCore()
