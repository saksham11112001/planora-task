/**
 * Invite someone to an org WITHOUT going through Supabase's built-in SMTP.
 *
 * Why this exists
 * ---------------
 * admin.auth.admin.inviteUserByEmail() sends the invitation through Supabase's
 * own mail service, which is rate limited to a handful of messages per hour.
 * Once that budget is spent the call fails outright with
 * "email rate limit exceeded" and NOTHING happens: no auth user, no membership
 * row, and no email. Invites silently stop working for the rest of the hour —
 * and a bulk member import blows the budget within seconds.
 *
 * admin.auth.admin.generateLink() only MINTS the link; it sends nothing, so it
 * is not rate limited. We deliver the link over Brevo, the transport every
 * other product email already uses.
 *
 * Returns the auth user id so callers can add the membership row themselves.
 */
import { sendTeamInviteEmail } from '@/lib/email/send'

export interface InviteResult {
  /** Auth user id — present whether the account was created or already existed. */
  userId:  string | null
  /** True when the invitation email was delivered. */
  emailed: boolean
  /** Set when the invite could not be completed at all. */
  error:   string | null
}

/**
 * Find an auth user by address, across EVERY page.
 *
 * listUsers() with no arguments returns page 1 at the GoTrue default of 50
 * users, and nothing in its shape says so -- it hands back a plain array that
 * looks complete. The caller below searched that array, so once the project
 * passed 50 auth accounts, re-inviting anyone whose account sorted beyond the
 * first page failed with "User exists in auth but could not be resolved".
 *
 * That lands on exactly the people most likely to be re-invited: an address
 * already in auth from an earlier invite takes this branch every time, while a
 * brand-new address never reaches it. So the fault grows silently with the
 * user table and looks arbitrary from outside -- some invites send, some do
 * not, and the address is the only thing that appears to differ.
 *
 * Bounded on purpose: 1000 is GoTrue's per-page ceiling, and stopping at a
 * short page means the usual case is still one request.
 */
async function findAuthUserByEmail(admin: any, email: string): Promise<any | null> {
  const PER_PAGE  = 1000
  const MAX_PAGES = 20   // 20k accounts, then give up rather than loop forever

  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: PER_PAGE })
    if (error) {
      console.error('[inviteUser] listUsers failed on page', page, '--', error.message)
      return null
    }
    const users = data?.users ?? []
    const hit   = users.find((u: any) => u.email?.toLowerCase() === email)
    if (hit) return hit
    if (users.length < PER_PAGE) return null   // last page, not found
  }

  console.error('[inviteUser] gave up looking for', email, 'after', MAX_PAGES, 'pages')
  return null
}

export async function inviteUserToOrg(
  admin: any,
  opts: {
    email:        string
    orgId:        string
    role:         string
    appUrl:       string
    /** Optional display name to seed on the auth user. */
    name?:        string | null
    /** Shown in the email as "X has added you". */
    inviterName?: string | null
    orgName?:     string | null
    /** Set false to create the account without emailing (bulk flows). */
    sendEmail?:   boolean
  },
): Promise<InviteResult> {
  const email    = opts.email.trim().toLowerCase()
  const metadata: Record<string, unknown> = {
    invited_to_org: opts.orgId,
    invited_role:   opts.role,
    ...(opts.name ? { full_name: opts.name } : {}),
  }
  const redirectTo = `${opts.appUrl}/auth/confirm`

  let actionLink: string | null = null
  let userId:     string | null = null

  const { data, error } = await admin.auth.admin.generateLink({
    type: 'invite', email, options: { data: metadata, redirectTo },
  })

  if (error) {
    // An auth user can exist without a public.users row — someone invited
    // before who never opened the link. 'invite' refuses those, so fall back to
    // a magic link, which signs the existing account in just the same. The
    // metadata must be written separately: only 'invite' accepts it.
    if (!/already|registered|exists/i.test(error.message ?? '')) {
      return { userId: null, emailed: false, error: error.message ?? 'Could not create the invitation' }
    }

    const existing = await findAuthUserByEmail(admin, email)
    if (!existing) {
      return { userId: null, emailed: false, error: 'User exists in auth but could not be resolved' }
    }
    userId = existing.id
    await admin.auth.admin.updateUserById(existing.id, {
      user_metadata: { ...(existing.user_metadata ?? {}), ...metadata },
    })

    const { data: magic, error: magicErr } = await admin.auth.admin.generateLink({
      type: 'magiclink', email, options: { redirectTo },
    })
    if (magicErr) {
      // The account is usable — they can still sign in normally — so this is
      // not a hard failure, just an undelivered email.
      return { userId, emailed: false, error: null }
    }
    actionLink = magic?.properties?.action_link ?? null
  } else {
    userId     = data?.user?.id ?? null
    actionLink = data?.properties?.action_link ?? null
  }

  if (opts.sendEmail === false || !actionLink) {
    return { userId, emailed: false, error: null }
  }

  const { error: sendErr } = (await sendTeamInviteEmail({
    to:          email,
    orgName:     opts.orgName ?? 'your workspace',
    inviterName: opts.inviterName ?? null,
    role:        opts.role,
    actionUrl:   actionLink,
  })) ?? {}

  return { userId, emailed: !sendErr, error: null }
}
