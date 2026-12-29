import crypto from 'node:crypto'
// `.ts` extension so bare Node can resolve it under the test runner. See
// the note in marketingToken.ts.
import { signingSecret } from './signingSecret.ts'

// 7-day expiry for email action tokens
const EXPIRY_MS = 7 * 24 * 60 * 60 * 1000

export type EmailAction = 'complete' | 'submit' | 'approve' | 'reject'

interface TokenPayload {
  taskId: string
  userId: string
  action: EmailAction
  exp:    number
}

// Throws in production when EMAIL_ACTION_SECRET is unset — see signingSecret.ts.
// Both directions fail closed, which is the point:
//   verifyActionToken  → /api/tasks/email-action catches and shows the error page
//   generateActionToken → the send fails loudly, rather than mailing a button
//                         anyone who read this repo could forge
function secret() {
  return signingSecret('a task email-action link')
}

function b64url(s: string) {
  return Buffer.from(s).toString('base64url')
}

function hmac(payload: string) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url')
}

export function generateActionToken(taskId: string, userId: string, action: EmailAction): string {
  const payload = b64url(JSON.stringify({ taskId, userId, action, exp: Date.now() + EXPIRY_MS }))
  return `${payload}.${hmac(payload)}`
}

export function verifyActionToken(token: string): TokenPayload {
  const dot = token.lastIndexOf('.')
  if (dot < 0) throw new Error('malformed token')

  const payload  = token.slice(0, dot)
  const sig      = Buffer.from(token.slice(dot + 1), 'base64url')
  const expected = Buffer.from(hmac(payload), 'base64url')

  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) {
    throw new Error('invalid signature')
  }

  const data: TokenPayload = JSON.parse(Buffer.from(payload, 'base64url').toString())
  if (data.exp < Date.now()) throw new Error('expired')
  return data
}
