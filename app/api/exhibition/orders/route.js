// app/api/exhibition/orders/route.js
// Member order creation for the Coop Exhibition module.
//   POST /api/exhibition/orders
// body: { member_id, delivery_branch_code, department_name, payment_option,
//         lines: [{ product_id, qty }] }
//
// Business rules:
//   - The active exhibition cycle is org-wide, not per member branch.
//   - The delivery branch determines which approved catalogue items are
//     available, and is stored on the order so admin and rep views report it
//     to the branch fulfilling the order.
//   - Each product price = vendor_price (the member price).
//   - Savings/Loan limits reuse the shared eligibility numbers, reduced by the
//     member's open exhibition exposure (Pending/Approved orders).
//   - Loan orders accrue interest at the cycle's loan_interest_rate_pct.
//   - One order, lines tagged per vendor, plus a vendor payment-status row per
//     vendor (the co-op pays vendors after the exhibition).
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabaseServer'
import { csrfGuard } from '@/lib/csrf'
import { validateMemberId, validateNumber, validatePaymentOption, validateSession } from '@/lib/validation'
import { notifyOrderPending } from '@/lib/exhibitionOrderNotify'
import { notifySoldOutForOrder } from '@/lib/stockOutAlerts'
import { loadBranchAccess } from '@/lib/exhibitionBranchAccess'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function isMissingTable(error, table) {
  const code = String(error?.code || '')
  if (code === '42P01') return true
  const msg = `${error?.message || ''} ${error?.details || ''}`.toLowerCase()
  return msg.includes(String(table || '').toLowerCase()) && (msg.includes('does not exist') || msg.includes('could not find the table'))
}

// Statuses that still consume this cycle's loan allowance. Confirmed orders
// have already been spent — excluding them would free the cap.

// migrations/short-exhibition-order-numbers.sql is live, so there is no
// long-format fallback: if the allocator fails we surface an error instead of
// silently minting an EXH-2026-XXXXXX invoice id.
async function allocateOrderId(supabase) {
  const { data, error } = await supabase.rpc('next_exhibition_order_id')
  if (error || !data) {
    throw new Error(`Order number allocation failed: ${error?.message || 'no value returned'}`)
  }
  return String(data)
}

// GET /api/exhibition/orders — the caller's exhibition orders with their
// lines (used by the confirmation + any member-facing view).
// Pass &status_only=1 to fetch just order_id + status (used by the member's
// status-toast poll so it stays light).
//
// Ownership comes from the signed session: a member only ever reads their own
// orders, whatever member_id the URL carries. An admin may pass member_id to
// read another member's orders (the /orders?admin=true view).
export async function GET(req) {
  try {
    const { searchParams } = new URL(req.url)
    const requestedMemberId = String(searchParams.get('member_id') || '').trim().toUpperCase()

    const session = await validateSession(req)
    if (!session.valid) {
      return NextResponse.json({ ok: false, error: 'Please sign in to view your orders.' }, { status: 401 })
    }
    const role = String(session.claims?.role || '')
    const ownMemberId = String(session.claims?.member_id || '').trim().toUpperCase()

    let memberId
    if (role === 'member') {
      if (!ownMemberId) {
        return NextResponse.json(
          { ok: false, error: 'Your session is missing a member id. Please sign in again.' },
          { status: 401 }
        )
      }
      if (requestedMemberId && requestedMemberId !== ownMemberId) {
        return NextResponse.json({ ok: false, error: 'You can only view your own orders.' }, { status: 403 })
      }
      memberId = ownMemberId
    } else if (role === 'admin') {
      if (!requestedMemberId) {
        return NextResponse.json({ ok: false, error: 'member_id is required' }, { status: 400 })
      }
      memberId = requestedMemberId
    } else {
      // Rep and vendor sessions carry no member identity; their member-facing
      // order list is empty (the rep portal has its own exhibition view).
      return NextResponse.json({ ok: true, orders: [] })
    }

    const statusOnly = searchParams.get('status_only') === '1'
    const supabase = createClient()
    const { data: orders, error } = await supabase
      .from('exhibition_orders')
      .select(
        statusOnly
          ? 'id, order_id, status'
          : 'id, order_id, cycle_id, status, payment_option, total_qty, total_amount, created_at, approved_at, ready_at, delivered_at, cancelled_at, cancelled_reason, member_confirmed_at, member_name_snapshot, branch:branches(id, name, code), lines:exhibition_order_lines(id, product_id, vendor_id, product_name, sku, unit, final_price, qty, amount, image_url:exhibition_products(image_url), vendor:exhibition_vendors(name))'
      )
      .eq('member_id', memberId)
      .order('created_at', { ascending: false })
    if (error) {
      if (isMissingTable(error, 'exhibition')) {
        return NextResponse.json({ ok: false, error: 'Coop Exhibition is not set up yet.' }, { status: 500 })
      }
      return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    }

    return NextResponse.json({
      ok: true,
      orders: (orders || []).map((o) => ({
        ...o,
        lines: (o.lines || []).map((l) => {
          const { vendor, ...rest } = l
          return {
            ...rest,
            image_url: l.image_url?.image_url || '',
            vendor_name: vendor?.name || '',
          }
        }),
      })),
    })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to load orders' }, { status: 500 })
  }
}

export async function POST(req) {
  const csrfResponse = csrfGuard(req)
  if (csrfResponse) return csrfResponse
  try {
    const session = await validateSession(req, 'member')
    if (!session.valid) {
      return NextResponse.json({ ok: false, error: 'Please sign in to place an order.' }, { status: 401 })
    }

    const body = await req.json().catch(() => ({}))

    // The order belongs to the signed-in member. Any member_id in the body is
    // ignored, so nobody can order (or spend limits) on another account.
    const memberIdRes = validateMemberId(String(session.claims?.member_id || ''))
    if (!memberIdRes.isValid) {
      return NextResponse.json(
        { ok: false, error: 'Your session is missing a member id. Please sign in again.' },
        { status: 401 }
      )
    }

    const paymentRes = validatePaymentOption(String(body.payment_option || ''))
    if (!paymentRes.isValid) return NextResponse.json({ ok: false, error: paymentRes.error }, { status: 400 })
    // Cash is no longer an exhibition payment method: stands are paid directly
    // by the member, so nothing about a cash purchase belongs on a co-op order.
    if (paymentRes.sanitized === 'Cash') {
      return NextResponse.json({ ok: false, error: 'Cash is not a payment method for the exhibition. Choose Savings or Loan.' }, { status: 400 })
    }

    const linesRaw = Array.isArray(body.lines) ? body.lines : []
    if (!linesRaw.length) return NextResponse.json({ ok: false, error: 'Your cart is empty' }, { status: 400 })
    if (linesRaw.length > 60) return NextResponse.json({ ok: false, error: 'Too many items in one order' }, { status: 400 })

    const lines = []
    for (const l of linesRaw) {
      const pid = Number(l?.product_id)
      if (!Number.isFinite(pid) || pid <= 0) {
        return NextResponse.json({ ok: false, error: 'Invalid product in order' }, { status: 400 })
      }
      const qtyRes = validateNumber(l?.qty, { min: 1, max: 9999, integer: true })
      if (!qtyRes.isValid) return NextResponse.json({ ok: false, error: `Invalid quantity for a product: ${qtyRes.error}` }, { status: 400 })
      lines.push({ product_id: pid, qty: qtyRes.value })
    }

    const memberId = memberIdRes.sanitized.toUpperCase()
    const paymentOption = paymentRes.sanitized
    const deliveryBranchCode = String(body.delivery_branch_code || '').trim().toUpperCase()
    const departmentName = String(body.department_name || '').trim()
    if (!deliveryBranchCode) return NextResponse.json({ ok: false, error: 'Delivery branch is required' }, { status: 400 })
    if (!departmentName) return NextResponse.json({ ok: false, error: 'Department is required' }, { status: 400 })

    const supabase = createClient()

    // Member + phone
    const { data: member, error: mErr } = await supabase
      .from('members')
      .select('member_id, full_name, category, savings, loans, global_limit, phone, portal_enabled')
      .eq('member_id', memberId)
      .maybeSingle()
    if (mErr) {
      if (isMissingTable(mErr, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: mErr.message }, { status: 500 })
    }
    if (!member || member.portal_enabled === false) return NextResponse.json({ ok: false, error: 'Member not found' }, { status: 404 })

    const phoneDigits = String(member.phone || '').replace(/\D/g, '')
    if (!phoneDigits) {
      return NextResponse.json({ ok: false, error: 'Phone number is required. Update your phone before ordering.' }, { status: 400 })
    }
    if (phoneDigits.length !== 11) {
      return NextResponse.json({ ok: false, error: 'Phone number must be exactly 11 digits. Update your phone before ordering.' }, { status: 400 })
    }

    // The DELIVERY branch decides what the member can buy and where they
    // collect it — the branch on their member file does not. Members pick a
    // location in the cart, so a file with no home branch must still be able
    // to shop.

    // Delivery branch must exist
    const { data: deliveryBranch } = await supabase
      .from('branches')
      .select('id, code, name')
      .eq('code', deliveryBranchCode)
      .maybeSingle()
    if (!deliveryBranch) return NextResponse.json({ ok: false, error: 'Delivery branch not found' }, { status: 404 })

    // Delivery is only offered where the open season actually has goods —
    // checked against the cycle's products once the cycle is resolved below.

    // The active season — org-wide now, so a member of any branch orders
    // from the same cycle and the branch only decides what they can buy.
    const { data: cycle, error: cycErr } = await supabase
      .from('exhibition_cycles')
      .select('id, name, status, starts_at, ends_at, loan_interest_rate_pct, exh_loan_cap_include_interest')
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .maybeSingle()
    if (cycErr) {
      if (isMissingTable(cycErr, 'exhibition')) {
        return NextResponse.json(
          { ok: false, error: 'Coop Exhibition is not set up yet. Run the exhibition migration in Supabase.' },
          { status: 500 }
        )
      }
      return NextResponse.json({ ok: false, error: cycErr.message }, { status: 500 })
    }
    if (!cycle) return NextResponse.json({ ok: false, error: 'The Coop Exhibition is closed right now.' }, { status: 400 })

    // Dates are per branch now: the branch participation check below applies
    // its own window (or, for a branch with no row, this season's window).
    const cycleId = Number(cycle.id)

    // A branch that is planned, winding down or closed takes no NEW orders.
    // Its pending orders are still approved, delivered and cancelled by the
    // desk — those paths are gated on the cycle, not on this row.
    const branchAccess = await loadBranchAccess(supabase, cycle)
    if (!branchAccess(deliveryBranch.id).openForOrders) {
      return NextResponse.json(
        {
          ok: false,
          error: `${deliveryBranch.name || 'This branch'} is not taking new exhibition orders right now. Choose another location.`,
        },
        { status: 400 }
      )
    }

    // Delivery is only offered where the open season actually has goods.
    const { count: delivProducts } = await supabase
      .from('exhibition_products')
      .select('id', { count: 'exact', head: true })
      .eq('cycle_id', cycleId)
      .eq('branch_id', deliveryBranch.id)
      .eq('status', 'active')
      .eq('approval_status', 'approved')
    if (!delivProducts) {
      return NextResponse.json(
        { ok: false, error: 'Delivery is only available at branches taking part in this exhibition.' },
        { status: 400 }
      )
    }

    // Duplicate guard — same member, payment, products and qty within 30s.
    // This is a courtesy check, not the race guard; the RPC below is atomic.
    const createdSince = new Date(Date.now() - 30_000).toISOString()
    const lineSig = [...lines]
      .map((l) => `${l.product_id}x${l.qty}`)
      .sort()
      .join('|')
    const { data: recent } = await supabase
      .from('exhibition_orders')
      .select('id, order_id, created_at')
      .eq('member_id', memberId)
      .eq('payment_option', paymentOption)
      .eq('status', 'Pending')
      .gte('created_at', createdSince)
      .order('created_at', { ascending: false })
      .limit(5)
    for (const r of recent || []) {
      const { data: recentLines } = await supabase
        .from('exhibition_order_lines')
        .select('product_id, qty')
        .eq('order_id', r.id)
      const sig = (recentLines || [])
        .map((l) => `${l.product_id}x${l.qty}`)
        .sort()
        .join('|')
      if (sig === lineSig) {
        return NextResponse.json({ ok: true, order_id: r.order_id, duplicate: true })
      }
    }

    // ── Atomic checkout ────────────────────────────────────────────────
    // The RPC locks the member, prices the products, enforces the cap,
    // reserves stock, and writes the order + lines + vendor rows in one
    // transaction. If any step fails, PostgreSQL rolls all of it back.
    let lastError = 'Could not create the order.'
    for (let attempt = 0; attempt < 3; attempt++) {
      let orderId
      try {
        orderId = await allocateOrderId(supabase)
      } catch (allocErr) {
        console.error('Exhibition order number allocation failed:', allocErr.message)
        return NextResponse.json(
          { ok: false, error: 'Could not allocate an order number. Please try again in a moment.' },
          { status: 503 }
        )
      }
      const { data: result, error: rpcErr } = await supabase.rpc('create_exhibition_order_atomic', {
        p_order_id: orderId,
        p_cycle_id: cycleId,
        p_branch_id: Number(deliveryBranch.id),
        p_member_id: memberId,
        p_payment_option: paymentOption,
        p_lines: lines,
      })

      if (rpcErr) {
        const msg = String(rpcErr.message || '')
        if (msg.includes('EXHIBITION_DUPLICATE_ORDER')) {
          lastError = 'Could not allocate an order number. Please try again.'
          continue
        }
        if (msg.includes('EXHIBITION_OVERSELL')) {
          return NextResponse.json(
            { ok: false, error: 'Not enough stock for an item in your cart. Some items may have sold out.' },
            { status: 400 }
          )
        }
        if (msg.includes('EXHIBITION_CLOSED')) {
          return NextResponse.json(
            { ok: false, error: 'The Coop Exhibition is closed right now.' },
            { status: 400 }
          )
        }
        if (msg.includes('EXHIBITION_PRODUCT_UNAVAILABLE')) {
          return NextResponse.json(
            { ok: false, error: 'A product in your cart is no longer available.' },
            { status: 400 }
          )
        }
        return NextResponse.json({ ok: false, error: rpcErr.message || 'Failed to place order' }, { status: 500 })
      }

      if (!result?.ok) {
        return NextResponse.json({ ok: false, error: result?.error || 'Could not place the order.' }, { status: 400 })
      }

      // A double-tapped checkout: the atomic function saw the first request's
      // order under the member lock and returned it. Answer as success for the
      // same order, and do not notify the desk a second time.
      if (result.duplicate) {
        return NextResponse.json({ ok: true, order_id: result.order_id, duplicate: true })
      }

      // The admin desk approves next, so it is told the moment the order
      // exists — including orders raised by a counter invoice.
      await notifyOrderPending(supabase, [
        { order_id: result.order_id, member_id: memberId, total: Number(result.total || 0) },
      ])

      // Anything this order took to zero is now sold out; tell its stand, and
      // the vendor portal will offer them the new quantity.
      await notifySoldOutForOrder(supabase, { orderNumber: result.order_id })

      return NextResponse.json({
        ok: true,
        order_id: result.order_id,
        total: Number(result.total || 0),
        principal: Number(result.principal || 0),
        interest: Number(result.interest || 0),
        payment_option: paymentOption,
        eligibility: {
          savingsEligible: Number(result.eligibility?.savingsEligible || 0),
          loanEligible: Number(result.eligibility?.loanEligible || 0),
        },
      })
    }

    return NextResponse.json({ ok: false, error: lastError }, { status: 500 })

  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message || 'Failed to place order' }, { status: 500 })
  }
}
