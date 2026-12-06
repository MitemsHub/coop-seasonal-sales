// app/api/admin/exhibition/vendors/route.js
// Admin management of exhibition vendors (accounts are admin-created; vendors
// sign in with code + passcode). Code and passcode are generated when omitted.
//   GET  — list vendors (filter: cycle_id, branch_id, q)
//   POST — create a vendor account; returns the plaintext login once
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { validateSession, sanitizeString } from '@/lib/validation'
import { hashPasscode, passcodeLookup } from '@/lib/passcodeHash'
import { encryptPasscode, withPasscodeFallback } from '@/lib/passcodeVault'
import { generateVendorCode, generatePasscodeRecord } from '@/lib/vendorCredentials'
import { isValidEmail, normalizeEmail } from '@/lib/emailAddress'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function isMissingTable(error, table) {
  const code = String(error?.code || '')
  if (code === '42P01') return true
  const msg = `${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes(String(table || '').toLowerCase()) && (msg.includes('does not exist') || msg.includes('could not find the table'))
}

export async function GET(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const { searchParams } = new URL(request.url)
    const cycleId = Math.trunc(Number(searchParams.get('cycle_id') || 0))
    const branchId = Math.trunc(Number(searchParams.get('branch_id') || 0))
    const q = String(searchParams.get('q') || '').trim()

    const supabase = createClient()
    const selectVendors = ({ lastLogin, failedLogins, profile = true }) => {
      const signInColumns = [
        lastLogin ? 'last_login_at' : null,
        failedLogins ? 'failed_login_count, last_failed_login_at' : null,
      ]
        .filter(Boolean)
        .join(', ')
      let query = supabase
        .from('exhibition_vendors')
        .select(
          `id, cycle_id, branch_id, name, code, email, phone, address, status, login_sent_at, ${signInColumns ? `${signInColumns}, ` : ''}${profile ? 'about, category, ' : ''}created_at, branches:branch_id(name, code), cycles:cycle_id(name, code)`
        )
        .order('name')
      if (cycleId > 0) query = query.eq('cycle_id', cycleId)
      if (branchId > 0) query = query.eq('branch_id', branchId)
      if (q) query = query.or(`name.ilike.%${q}%,code.ilike.%${q}%,email.ilike.%${q}%,phone.ilike.%${q}%`)
      return query
    }

    const isMissingColumn = (err, column) =>
      String(err?.code || '') === '42703' && String(err?.message || '').includes(column)

    // Sign-in columns come from migrations; until they run the list still loads
    // without them, dropping one group of columns at a time.
    let { data, error } = await selectVendors({ lastLogin: true, failedLogins: true })
    if (isMissingColumn(error, 'failed_login_count') || isMissingColumn(error, 'last_failed_login_at')) {
      ;({ data, error } = await selectVendors({ lastLogin: true, failedLogins: false }))
    }
    if (isMissingColumn(error, 'last_login_at')) {
      ;({ data, error } = await selectVendors({ lastLogin: false, failedLogins: false }))
    }
    // The stand-profile columns arrive with their own migration: drop just
    // those and keep the sign-in columns the list already loaded.
    if (isMissingColumn(error, 'about') || isMissingColumn(error, 'category')) {
      let retry = await selectVendors({ lastLogin: true, failedLogins: true, profile: false })
      if (isMissingColumn(retry.error, 'failed_login_count') || isMissingColumn(retry.error, 'last_failed_login_at')) {
        retry = await selectVendors({ lastLogin: true, failedLogins: false, profile: false })
      }
      if (isMissingColumn(retry.error, 'last_login_at')) {
        retry = await selectVendors({ lastLogin: false, failedLogins: false, profile: false })
      }
      ;({ data, error } = retry)
    }
    if (error) {
      if (isMissingTable(error, 'exhibition')) {
        return NextResponse.json({ ok: false, error: 'Coop Exhibition is not set up yet. Run migrations/add-coop-exhibition-module.sql in Supabase.' }, { status: 500 })
      }
      return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    }

    // The locations this season actually has stands in, for the list's location
    // picker. Read from every vendor in the cycle (not the filtered rows above),
    // or narrowing to one branch would empty the picker with no way back.
    let scope = supabase.from('exhibition_vendors').select('branch_id, branches:branch_id(name, code)')
    if (cycleId > 0) scope = scope.eq('cycle_id', cycleId)
    const { data: scopeRows } = await scope
    const branchMap = new Map()
    for (const row of scopeRows || []) {
      const id = Number(row.branch_id)
      if (!Number.isFinite(id) || id <= 0 || branchMap.has(id)) continue
      branchMap.set(id, { id, name: row.branches?.name || '', code: row.branches?.code || '' })
    }
    const branchOptions = [...branchMap.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)))

    return NextResponse.json({
      ok: true,
      branches: branchOptions,
      vendors: (data || []).map((v) => ({
        ...v,
        branch_name: v.branches?.name || '',
        branch_code: v.branches?.code || '',
        cycle_name: v.cycles?.name || '',
        cycle_code: v.cycles?.code || '',
      })),
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load vendors' }, { status: 500 })
  }
}

export async function POST(request) {
  const session = await validateSession(request, 'admin')
  if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  try {
    const body = await request.json().catch(() => ({}))
    const cycleId = Math.trunc(Number(body.cycle_id || 0))
    const branchId = Math.trunc(Number(body.branch_id || 0))
    if (!Number.isFinite(cycleId) || cycleId <= 0) return NextResponse.json({ ok: false, error: 'Cycle is required' }, { status: 400 })
    if (!Number.isFinite(branchId) || branchId <= 0) return NextResponse.json({ ok: false, error: 'Branch is required' }, { status: 400 })

    const name = sanitizeString(body.name || '', { maxLength: 255, encodeHtml: false })
    if (!name) return NextResponse.json({ ok: false, error: 'Vendor name is required' }, { status: 400 })

    const email = normalizeEmail(body.email)
    if (email && !isValidEmail(email)) {
      return NextResponse.json({ ok: false, error: 'Enter a valid email address' }, { status: 400 })
    }

    let code = sanitizeString(body.code || '', { maxLength: 50, encodeHtml: false }).toUpperCase()
    const generatedCode = !code
    let passcode = sanitizeString(body.passcode || '', { maxLength: 50, encodeHtml: false })
    const generatedPasscode = !passcode
    if (!generatedPasscode && passcode.length < 4) {
      return NextResponse.json({ ok: false, error: 'Passcode must be at least 4 characters' }, { status: 400 })
    }

    const phone = sanitizeString(body.phone || '', { maxLength: 30, encodeHtml: false })
    const address = sanitizeString(body.address || '', { maxLength: 300, encodeHtml: false })

    const supabase = createClient()
    const [{ data: existing, error: codeError }, branchResult] = await Promise.all([
      supabase.from('exhibition_vendors').select('code, passcode_lookup'),
      generatedCode
        ? supabase.from('branches').select('id, code').eq('id', branchId).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ])
    if (codeError) return NextResponse.json({ ok: false, error: codeError.message }, { status: 500 })
    if (branchResult.error) return NextResponse.json({ ok: false, error: branchResult.error.message }, { status: 500 })

    const takenLookups = new Set((existing || []).map((v) => v.passcode_lookup).filter(Boolean))
    if (generatedCode) {
      if (!branchResult.data) return NextResponse.json({ ok: false, error: 'Branch not found' }, { status: 404 })
      try {
        code = generateVendorCode({
          taken: new Set((existing || []).map((v) => String(v.code || '').toUpperCase())),
        })
      } catch (e) {
        return NextResponse.json({ ok: false, error: e.message }, { status: 400 })
      }
    }

    let lookup
    if (generatedPasscode) {
      ;({ passcode, lookup } = generatePasscodeRecord({ takenLookups }))
    } else {
      lookup = passcodeLookup(passcode)
      if (takenLookups.has(lookup)) {
        return NextResponse.json({ ok: false, error: 'That passcode is already assigned to another vendor.' }, { status: 409 })
      }
    }

    const record = {
      cycle_id: cycleId,
      branch_id: branchId,
      name,
      code,
      passcode: await hashPasscode(passcode),
      passcode_lookup: lookup,
      // Sealed copy for the admin's "View login" sheet. The hash above remains
      // what the vendor signs in with.
      passcode_encrypted: encryptPasscode(passcode),
      email,
      phone,
      address,
      status: body.status === 'suspended' ? 'suspended' : 'active',
    }
    const insertVendor = (row) =>
      supabase
        .from('exhibition_vendors')
        .insert(row)
        .select('id, cycle_id, branch_id, name, code, email, phone, address, status, login_sent_at, created_at')
        .single()

    // Still creates the vendor if the encryption migration has not run yet,
    // just without the recoverable copy.
    let { data, error } = await withPasscodeFallback(record, insertVendor)

    if (error) {
      if (String(error.code || '') === '23505') {
        if (String(error.constraint || '').includes('passcode_lookup')) {
          return NextResponse.json({ ok: false, error: 'That passcode is already assigned to another vendor.' }, { status: 409 })
        }
        return NextResponse.json({ ok: false, error: `Vendor code "${code}" already exists. Use a unique code.` }, { status: 409 })
      }
      if (isMissingTable(error, 'exhibition')) {
        return NextResponse.json({ ok: false, error: 'Coop Exhibition is not set up yet. Run migrations/add-coop-exhibition-module.sql in Supabase.' }, { status: 500 })
      }
      return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    }

    return NextResponse.json({
      ok: true,
      vendor: data,
      credentials: {
        code,
        passcode,
        generated_code: generatedCode,
        generated_passcode: generatedPasscode,
      },
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to create vendor' }, { status: 500 })
  }
}
