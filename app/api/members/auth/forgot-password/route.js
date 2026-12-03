// app/api/members/auth/forgot-password/route.js
// Send a password-reset VERIFICATION CODE (6-digit OTP) to the member's
// registered email, through the SAME Supabase OTP send the sign-up and sign-in
// screens use, so a member sees one message shape for every code they get.
//   POST { memberId } → { ok }, or { error } when Supabase rejected the send
//                (rate limit / SMTP / redirect). Unknown members still get
//                { ok } so account existence is not revealed.
//   GET  → admin-only debug echo of the origin/env used for the code's redirect
//
// WHY A CODE AND NOT A RESET LINK:
// The original flow sent a recovery LINK. Those messages never reach the
// member — Gmail silently discards account-recovery mail coming from the
// co-op's shared-hosting SMTP while delivering short verification codes fine
// (see docs/password-reset-deliverability-diagnosis.md).
//
// ONE SEND, THE SAME ONE SIGN-UP USES:
// /api/members/auth/send-otp sends sign-up/sign-in codes with the anon
// signInWithOtp call, and those are the messages members actually receive —
// the portal posts them to cbn.gov.ng, Gmail and Yahoo inboxes every day. A
// reset therefore makes the identical call instead of a second template: one
// message shape, one verification path (verify-otp accepts the code as type
// 'email'), one behaviour to watch on every provider. The recovery template
// send was dropped because a live send returned 200 and no one could show it
// arriving — "accepted" is not "delivered".
//
// The member verifies the code, which hands back a Supabase session token, and
// then /api/members/auth/set-password sets the new password on the SAME auth
// account. Nothing is deleted and the member never has to sign up again.
//
// To avoid leaking account existence, the "this member cannot receive a
// code" paths (unknown ID, outside the portal cohort, no email on file) still
// return the same generic { ok: true } as a successful send, with the
// concrete reason on the server console. A send that SUPABASE REJECTED is
// different: that is reported back as an error, because answering "code sent"
// for a mail that was never handed to SMTP is what hid this failure — the
// member waited for an email the system had already failed to produce.
//
// A MISSING (or mismatched) AUTH ACCOUNT IS NOT ONE OF THOSE PATHS.
// signInWithOtp({ shouldCreateUser: false }) answers 200 and sends nothing when
// the address has no Supabase Auth user — no error to report, no mail to wait
// for. Members whose auth account sits on their alternative email, or whose
// account was cleaned up as stale, hit exactly that. This route therefore
// makes sure a confirmed auth user exists for the member's PRIMARY address and
// links it to their row before sending, so "code sent" is only ever said for a
// send that really happened.
import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { createClient as createDbClient } from '@/lib/supabaseServer'
import { checkRateLimit, rateLimitResponse } from '@/lib/rateLimit'
import { validateSession } from '@/lib/validation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Service-role client: admin work only (find/create/confirm/link the auth
// account). The send itself uses the anonymous client, exactly like send-otp.
const authServiceRole = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
)

// Anonymous client — the same key the member sign-up/in screens send with, so
// the reset code is the same send through the same template.
const authAnon = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
)

// Send the 6-digit code with the exact call send-otp makes (anon client,
// member_id in the metadata, the same redirect), so one template, one code
// type and one set of provider behaviours cover sign-up, sign-in and reset.
// The account must already exist and be confirmed — ensureAuthAccount does
// that first, because signInWithOtp answers 200 and sends nothing otherwise.
// A rejected send is logged with its Supabase code and status (see POST) so it
// can never hide behind a "code sent" message again.
async function sendResetCode(primary, mid, redirectTo) {
  try {
    const { error } = await authAnon.auth.signInWithOtp({
      email: primary,
      options: {
        shouldCreateUser: false,
        data: { member_id: mid },
        emailRedirectTo: redirectTo,
      },
    })
    if (error) {
      console.warn(`[forgot-password] sign-in code failed for ${mid}: ${error.message}`)
      return error
    }
    return null
  } catch (e) {
    console.warn(`[forgot-password] sign-in code crashed for ${mid}:`, e?.message || e)
    return e
  }
}

// Resolves the URL-of-origin the member's browser sees, so the emailRedirectTo
// handed to Supabase (it must be on the project's allow-list) points at a page
// that exists. Order:
//   1. explicit NEXT_PUBLIC_SITE_URL (must be a full http(s) URL)
//   2. request Origin header (browser origin, works behind proxies)
//   3. request Host + x-forwarded-proto headers
function resolveSiteOrigin(request) {
  const direct = (process.env.NEXT_PUBLIC_SITE_URL || '').replace(/\/+$/, '')
  if (direct && /^https?:\/\//i.test(direct)) return direct
  if (request?.headers) {
    const origin = request.headers.get('origin')
    if (origin && /^https?:\/\//i.test(origin)) return origin
    const host = request.headers.get('host')
    if (host) {
      const proto =
        request.headers.get('x-forwarded-proto') ||
        (/^(localhost|127\.)/i.test(host) ? 'http' : 'https')
      return `${proto}://${host}`
    }
  }
  if (direct) return direct // configured but unprefixed — better than nothing
  return ''
}

// Find (or create) the confirmed auth user for the member's PRIMARY inbox and
// link it to the member row. An UNCONFIRMED account can make Supabase fall back
// to a confirmation LINK instead of a 6-digit code, and a missing account makes
// the send a silent no-op — both are exactly the failures this flow must not
// have. Never fatal: if the admin API hiccups we still attempt the send.
async function ensureAuthAccount(member) {
  const email = String(member?.email || '').trim().toLowerCase()
  if (!email) return null

  const confirm = async (user) => {
    if (user.email_confirmed_at) return user.id
    const { error } = await authServiceRole.auth.admin.updateUserById(user.id, { email_confirm: true })
    if (error) {
      console.warn('[forgot-password] could not confirm auth account (proceeding):', error.message)
    } else {
      console.log(`[forgot-password] confirmed previously unconfirmed account ${user.id}`)
    }
    return user.id
  }

  try {
    // Fast path: almost every member row already points at the right auth
    // account, and one lookup replaces a scan through every auth user.
    if (member.auth_user_id) {
      const { data } = await authServiceRole.auth.admin.getUserById(member.auth_user_id)
      const linked = data?.user
      if (linked && (linked.email || '').toLowerCase() === email) return await confirm(linked)
    }

    let user = null
    let page = 1
    const perPage = 1000
    while (!user) {
      const { data, error } = await authServiceRole.auth.admin.listUsers({ page, perPage })
      if (error || !data?.users?.length) {
        if (error) console.warn('[forgot-password] auth user list failed (proceeding):', error.message)
        break
      }
      user = data.users.find((u) => (u.email || '').toLowerCase() === email) || null
      if (data.users.length < perPage) break // last page
      page += 1
      if (page > 10) break
    }

    if (!user) {
      const { data: created, error: createErr } = await authServiceRole.auth.admin.createUser({
        email,
        email_confirm: true,
        user_metadata: { member_id: member.member_id },
      })
      if (createErr) {
        console.warn('[forgot-password] could not create auth account (proceeding):', createErr.message)
        return null
      }
      user = created?.user || null
      console.log(`[forgot-password] created auth account for ${member.member_id} (${email})`)
    }

    return user ? await confirm(user) : null
  } catch (e) {
    console.warn('[forgot-password] auth account check crashed (proceeding):', e?.message || e)
    return null
  }
}

export async function POST(request) {
  try {
    const { memberId } = await request.json().catch(() => ({}))
    const mid = String(memberId || '').trim().toUpperCase()

    if (!mid) {
      return NextResponse.json({ error: 'Member ID is required' }, { status: 400 })
    }

    // Rate limit: 3 reset requests per member per 10 minutes
    const resetLimit = checkRateLimit('forgot-pw', mid, 3, 10 * 60 * 1000)
    if (!resetLimit.allowed) return rateLimitResponse(resetLimit.retryAfterMs)

    const siteOrigin = resolveSiteOrigin(request)

    // Look up the member's email
    const db = createDbClient()
    const { data: member, error: mErr } = await db
      .from('members')
      .select('member_id, email, auth_user_id, portal_enabled')
      .eq('member_id', mid)
      .maybeSingle()

    if (mErr) {
      console.error('[forgot-password] members lookup failed:', mErr.message)
      return NextResponse.json({ error: mErr.message }, { status: 500 })
    }
    if (!member || member.portal_enabled === false || !member.email) {
      // Unknown member / not in the portal cohort / no email — never reveal
      // which; the concrete reason is on the server console.
      console.warn(
        `[forgot-password] ${mid}: no reset code sent (${member ? (member.portal_enabled === false ? 'not in cohort' : 'missing email') : 'unknown member'})`
      )
      return NextResponse.json({ ok: true })
    }

    // The send must target a real auth user, or Supabase answers 200 and mails
    // nothing (see the header). Create/confirm the account first, then keep the
    // member row pointing at it so the password set at the end of this flow
    // lands on the same account the member will sign in with.
    const authUserId = (await ensureAuthAccount(member)) || member.auth_user_id || null
    if (authUserId && authUserId !== member.auth_user_id) {
      const { error: linkErr } = await db
        .from('members')
        .update({ auth_user_id: authUserId })
        .eq('member_id', member.member_id)
      if (linkErr) {
        console.warn(`[forgot-password] could not link auth account for ${mid}:`, linkErr.message)
      }
    }

    // Supabase only honours this if it is a full origin; without one we omit it
    // rather than refuse to send the code (the member types it anyway). Same
    // destination as send-otp, so if a send ever falls back to a link it lands
    // where sign-in does; with the code template the member never sees it.
    const redirectTo = siteOrigin ? `${siteOrigin}/auth/callback` : undefined

    const primary = String(member.email).trim().toLowerCase()

    // ONE SEND PER REQUEST — deliberately. This route used to mail a second
    // copy to alternative_email; 613 members have one, so nearly every reset
    // burned TWO emails out of a single project-wide hourly budget that every
    // Supabase Auth send shares (30/hour on custom SMTP by default), and both
    // were competing with login OTPs and sign-up codes for the same room. The
    // reset screen only ever names the primary address, so the copy promised
    // nothing the member was looking for — it just pushed both sends over the
    // quota and made the code that mattered arrive late or not at all.
    // Restore the copy only if the budget is raised in the Supabase dashboard
    // (Authentication → Rate limits → Email send rate limit).
    // DELIVERY: one send, the sign-in code, identical to sign-up's send-otp
    // (see sendResetCode). The recovery template and the fallback cascade are
    // gone: one template, one verification type, one behaviour per provider.
    const otpError = await sendResetCode(primary, mid, redirectTo)

    if (otpError) {
      console.error(
        `[forgot-password] reset code FAILED for ${mid} (${member.email}):`,
        JSON.stringify({
          code: otpError.code,
          status: otpError.status,
          message: otpError.message,
          redirectTo: redirectTo || null,
        })
      )
      // Do NOT claim success here. The member's screen already says "code
      // sent" on { ok: true }, so reporting success on a rejected send is
      // what made this failure invisible — the code never left Supabase and
      // nobody had any reason to retry. The wording stays generic so the
      // response still distinguishes nothing about the account itself.
      const rateLimited =
        otpError.status === 429 ||
        /rate.?limit|too many|over_email_send_rate_limit|over_request_rate_limit/i.test(
          `${otpError.code || ''} ${otpError.message || ''}`
        )
      return NextResponse.json(
        {
          error: rateLimited
            ? 'Too many attempts. Please wait a minute before requesting another code.'
            : 'We could not send the reset code right now. Please try again in a few minutes.',
        },
        { status: rateLimited ? 429 : 502 }
      )
    }

    console.log(
      `[forgot-password] sign-in code sent to ${mid} (${member.email}, domain ${primary.split('@')[1] || 'unknown'})${siteOrigin ? ` → ${siteOrigin}/auth/callback` : ' (no site origin — code only)'}`
    )
    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[forgot-password] unexpected error:', e.message || e)
    return NextResponse.json({ error: e.message || 'Internal server error' }, { status: 500 })
  }
}

// Admin-only debug endpoint: echoes the origin the deployed environment will
// resolve and the exact emailRedirectTo this route would hand to Supabase (does
// not touch Supabase).
export async function GET(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  const origin = resolveSiteOrigin(request)
  return NextResponse.json({
    ok: true,
    mode: 'otp-code',
    env: {
      NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL || null,
      service_role_set: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
    },
    resolvedSiteOrigin: origin,
    redirectToExample: origin ? `${origin}/auth/callback` : null,
  })
}
