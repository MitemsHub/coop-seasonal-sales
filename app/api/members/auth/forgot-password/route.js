// app/api/members/auth/forgot-password/route.js
// Send a password-reset VERIFICATION CODE (6-digit OTP) to the member's
// registered email, using Supabase's RECOVERY flow so the message carries
// reset wording instead of the sign-in copy.
//   POST { memberId } → { ok }, or { error } when Supabase rejected the send
//                (rate limit / SMTP / redirect). Unknown members still get
//                { ok } so account existence is not revealed.
//   GET  → admin-only debug echo of the origin/env used to build the link
//
// WHY A CODE AND NOT A RESET LINK:
// The original flow sent a recovery LINK. Those messages never reach the
// member — Gmail silently discards account-recovery mail coming from the
// co-op's shared-hosting SMTP while delivering short verification codes fine
// (see docs/password-reset-deliverability-diagnosis.md).
//
// WHY resetPasswordForEmail AND NOT signInWithOtp:
// `signInWithOtp` always renders Supabase's *Magic Link* template, so a reset
// sent that way arrives wearing the sign-in copy ("complete your sign-in to
// the member portal"). The recovery flow renders the separate *Reset password*
// template, and GoTrue hands that template `{{ .Token }}` — the 6-digit code,
// not the long link token — so the member gets a genuinely reset-worded code
// email. It is verified as `type: 'recovery'` in verify-otp.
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

// Service-role client for admin work (ensure/link the auth account) and as one
// of the send paths below.
const authServiceRole = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
)

// Anonymous client — the same kind the sign-up / sign-in code uses, and those
// messages demonstrably reach members (docs/password-reset-deliverability-
// diagnosis.md). The reset send tries this path first.
const authAnon = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
)

// Send the 6-digit code. Three sends in order, each only if the one before it
// returned an error: the anonymous client (the proven sign-in-code path), the
// service-role client (same message, skips the anonymous send limits), then the
// recovery template (reset wording, but Gmail has been discarding it). Every
// step is logged so a silent failure cannot hide behind "code sent" again.
async function sendResetCode(primary, mid, redirectTo) {
  const options = {
    shouldCreateUser: false,
    data: { member_id: mid, reset_password: true },
  }
  const attempts = [
    { via: 'sign-in code (anon)', run: () => authAnon.auth.signInWithOtp({ email: primary, options }) },
    { via: 'sign-in code (service)', run: () => authServiceRole.auth.signInWithOtp({ email: primary, options }) },
    { via: 'recovery code', run: () => authServiceRole.auth.resetPasswordForEmail(primary, { redirectTo }) },
  ]

  let lastError = null
  for (const attempt of attempts) {
    try {
      const { error } = await attempt.run()
      if (!error) return { sentVia: attempt.via, error: null }
      lastError = error
      console.warn(`[forgot-password] ${attempt.via} failed for ${mid}: ${error.message}`)
    } catch (e) {
      lastError = e
      console.warn(`[forgot-password] ${attempt.via} crashed for ${mid}:`, e?.message || e)
    }
  }
  return { sentVia: null, error: lastError }
}

// Resolves the URL-of-origin the member's browser sees, so the recovery
// redirect (must be on Supabase's allow-list) points to a reachable page. Order:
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
  try {
    let user = null
    let page = 1
    const perPage = 1000
    while (!user) {
      const { data, error } = await authServiceRole.auth.admin.listUsers({ page, perPage })
      if (error || !data?.users?.length) {
        if (error) console.warn('[forgot-password] auth user list failed (proceeding):', error.message)
        break
      }
      user = data.users.find((u) => (u.email || '').toLowerCase() === email)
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
    } else if (!user.email_confirmed_at) {
      const { error: updErr } = await authServiceRole.auth.admin.updateUserById(user.id, {
        email_confirm: true,
      })
      if (updErr) {
        console.warn('[forgot-password] could not confirm auth account (proceeding):', updErr.message)
      } else {
        console.log(`[forgot-password] confirmed previously unconfirmed account ${user.id}`)
      }
    }

    return user?.id || null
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
    // rather than refuse to send the code (the member types it anyway).
    const redirectTo = siteOrigin ? `${siteOrigin}/reset-password` : undefined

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
    // DELIVERY: sign-in OTP first, recovery template last (see sendResetCode).
    // Login codes from this project reach Gmail every time, while mail sent
    // through the recovery template from the same SMTP host is dropped
    // silently (docs/password-reset-deliverability-diagnosis.md). A member who
    // never receives a code cannot reset anything, so the proven path runs
    // first; the recovery template is still attempted as a fallback so the
    // reset wording comes back on its own once mailbox reputation allows it.
    // /verify-otp tries both token types, so which path ran never reaches the
    // member.
    const { sentVia, error: otpError } = await sendResetCode(primary, mid, redirectTo)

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
      `[forgot-password] ${sentVia} sent to ${mid} (${member.email})${siteOrigin ? ` → ${siteOrigin}/reset-password` : ' (no site origin — code only)'}`
    )
    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[forgot-password] unexpected error:', e.message || e)
    return NextResponse.json({ error: e.message || 'Internal server error' }, { status: 500 })
  }
}

// Admin-only debug endpoint: echoes the origin the deployed environment will
// resolve for building any auth link (does not touch Supabase).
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
    redirectToExample: origin ? `${origin}/reset-password` : null,
  })
}
