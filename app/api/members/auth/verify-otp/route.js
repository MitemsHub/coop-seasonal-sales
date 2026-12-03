// app/api/members/auth/verify-otp/route.js
// Verify the OTP code the member received via email.
//   POST { memberId, token, type } → { ok, accessToken }
//
// Every code the portal sends is issued by signInWithOtp — the sign-up /
// sign-in code AND the forgot-password code (see forgot-password/route.js,
// which makes the identical call because that is the delivery members
// actually receive). GoTrue issues those as type 'email'. Type 'recovery'
// only covers a code from resetPasswordForEmail, which no route sends any
// more, so it is tried second purely as a fallback for an in-flight code:
// 'email' first means a reset code never costs a wasted attempt.
//
// On success, returns the Supabase Auth access token so the client can
// call the set-password endpoint in the next step.
import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { createClient as createDbClient } from '@/lib/supabaseServer'
import { checkRateLimit, rateLimitResponse } from '@/lib/rateLimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const authSupabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
)

export async function POST(request) {
  try {
    const { memberId, token } = await request.json().catch(() => ({}))
    const mid = String(memberId || '').trim().toUpperCase()
    const code = String(token || '').trim()

    if (!mid) {
      return NextResponse.json({ error: 'Member ID is required' }, { status: 400 })
    }
    if (!code || code.length < 4 || code.length > 8) {
      return NextResponse.json({ error: 'Please enter the OTP code sent to your email' }, { status: 400 })
    }

    // Rate limit: 5 OTP verify attempts per member per 15 minutes
    const verifyLimit = checkRateLimit('verify-otp', mid, 5, 15 * 60 * 1000)
    if (!verifyLimit.allowed) return rateLimitResponse(verifyLimit.retryAfterMs)

    // Look up the member's real email server-side (never trust the client)
    const db = createDbClient()
    const { data: member, error: mErr } = await db
      .from('members')
      .select('member_id, email, alternative_email, portal_enabled')
      .eq('member_id', mid)
      .maybeSingle()

    if (mErr || !member || !member.email || member.portal_enabled === false) {
      return NextResponse.json({ error: 'Member not found or no email on file' }, { status: 404 })
    }
    const addr = member.email.toLowerCase()

    // Verify the OTP with Supabase Auth. Four combinations, in order:
    //   primary inbox × 'email', alternative inbox × 'email', then the same two
    //   as 'recovery'.
    // 'email' is the type every code is issued under (signInWithOtp), so it
    // goes first; a client still asking to verify a reset as 'recovery' is
    // served by the fallback pair instead of failing on the first attempt.
    // A code is only ever valid under the type that issued it, so both are
    // tried rather than making the member guess which flow produced the mail.
    const altRaw = String(member.alternative_email || '').trim().toLowerCase()
    const altUsable =
      altRaw && altRaw !== addr && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(altRaw)
    const attempts = [
      { email: addr, type: 'email', via: 'primary' },
      ...(altUsable ? [{ email: altRaw, type: 'email', via: 'alternative' }] : []),
      { email: addr, type: 'recovery', via: 'primary' },
      ...(altUsable ? [{ email: altRaw, type: 'recovery', via: 'alternative' }] : []),
    ]

    let data = null
    let verifyError = null
    let verifiedVia = 'primary'
    for (const attempt of attempts) {
      const res = await authSupabase.auth.verifyOtp({
        email: attempt.email,
        token: code,
        type: attempt.type,
      })
      if (!res.error && res?.data?.session?.access_token) {
        data = res.data
        verifyError = null
        verifiedVia = attempt.via
        break
      }
      verifyError = res.error || verifyError
    }

    if (verifyError) {
      console.error('OTP verify error:', verifyError)
      return NextResponse.json(
        { error: verifyError.message || 'Invalid or expired OTP code' },
        { status: 401 }
      )
    }

    // data.session contains the access_token and refresh_token
    if (!data?.session?.access_token) {
      return NextResponse.json(
        { error: 'OTP verification failed. Please try again.' },
        { status: 401 }
      )
    }

    return NextResponse.json({
      ok: true,
      accessToken: data.session.access_token,
      verified_via: verifiedVia,
      user: {
        id: data.user?.id,
        email: data.user?.email,
      },
    })
  } catch (e) {
    return NextResponse.json({ error: e.message || 'Internal server error' }, { status: 500 })
  }
}
