// HMAC signature for one-click marketing unsubscribe links.
// Lives in lib/ (not the route file) because route files may only export handlers.
import crypto from 'node:crypto'
import { signingSecret } from './signingSecret'

// Throws in production when EMAIL_ACTION_SECRET is unset. That stops the
// engagement-email job from building a batch, which is the safe direction: an
// unsubscribe link signed with a repo-committed key lets a stranger opt other
// people out, and a link that cannot be trusted is worse than a send we skip.
function secret() {
  return signingSecret('a marketing unsubscribe link')
}

export function marketingUnsubSig(userId: string): string {
  return crypto.createHmac('sha256', secret()).update(`mkt-unsub:${userId}`).digest('base64url')
}

export function marketingUnsubUrl(userId: string): string {
  const app = process.env.NEXT_PUBLIC_APP_URL ?? 'https://upfloat.co'
  return `${app}/api/marketing/unsubscribe?u=${encodeURIComponent(userId)}&s=${marketingUnsubSig(userId)}`
}
