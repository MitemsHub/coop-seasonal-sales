// app/api/admin/exhibition/orders/[id]/route.js
// PATCH /api/admin/exhibition/orders/:id — edit a pending exhibition order.
//
// This used to cover counter invoices only, from one stand. A member's shop
// order and an invoice shared by several stands are just as fixable: the desk
// keys quantities and prices, and the order keeps each line with the stand it
// belongs to. What the edit must never do is leave the member's exposure, the
// stands' payables or the catalogue's stock disagreeing with the lines, so all
// of it happens in one transaction.
//
// Interest is recomputed from the season's rate. The payment option can be
// switched as well: the order moves to the other pool inside this transaction,
// so the exposure check measures it against the method it is saved with.
import { NextResponse } from 'next/server'
import { logExhibitionAudit } from '@/lib/exhibitionAudit'
import { validateSession } from '@/lib/validation'
import { transactionalQuery } from '@/lib/directDb'
import {
  recalcOrderTotals,
  releaseStock,
  reserveStock,
  syncVendorPayables,
} from '@/lib/exhibitionOrderLines'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_ITEMS = 40
const MAX_PRINCIPAL = 100_000_000
// No Cash: stands are paid directly, so a cash invoice never reaches the books.
const PAYMENTS = ['Savings', 'Loan']

function cleanText(v, max = 120) {
  return String(v ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, max)
}

function wholeNumber(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : NaN
}

export async function PATCH(req, { params }) {
  try {
    const session = await validateSession(req, 'admin')
    if (!session.valid) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

    const id = Math.trunc(Number((await params)?.id || 0))
    if (!Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ ok: false, error: 'Invalid invoice id' }, { status: 400 })
    }

    const body = await req.json().catch(() => ({}))
    const paymentOption = String(body?.payment_option || '').trim()
    if (!PAYMENTS.includes(paymentOption)) {
      return NextResponse.json({ ok: false, error: 'Choose Savings or Loan.' }, { status: 400 })
    }

    const rawItems = Array.isArray(body?.items) ? body.items : []
    if (rawItems.length === 0) return NextResponse.json({ ok: false, error: 'Add at least one item.' }, { status: 400 })
    if (rawItems.length > MAX_ITEMS) {
      return NextResponse.json({ ok: false, error: `An order can hold at most ${MAX_ITEMS} items.` }, { status: 400 })
    }

    const items = []
    for (const raw of rawItems) {
      const name = cleanText(raw?.name)
      const note = cleanText(raw?.note, 160)
      const qty = wholeNumber(raw?.qty)
      const price = wholeNumber(raw?.price)
      if (!name) return NextResponse.json({ ok: false, error: 'Every item needs a name.' }, { status: 400 })
      if (!Number.isFinite(qty) || qty <= 0) {
        return NextResponse.json({ ok: false, error: `Quantity for "${name}" must be at least 1.` }, { status: 400 })
      }
      if (!Number.isFinite(price) || price < 0) {
        return NextResponse.json({ ok: false, error: `Price for "${name}" cannot be negative.` }, { status: 400 })
      }
      items.push({
        name,
        note,
        qty,
        price,
        lineId: wholeNumber(raw?.line_id) || 0,
        vendorId: wholeNumber(raw?.vendor_id) || 0,
      })
    }

    const principal = items.reduce((sum, i) => sum + i.qty * i.price, 0)
    if (principal <= 0) return NextResponse.json({ ok: false, error: 'The order total must be more than zero.' }, { status: 400 })
    if (principal > MAX_PRINCIPAL) {
      return NextResponse.json({ ok: false, error: 'That total is too large for one order.' }, { status: 400 })
    }

    const actor = String(session.claims?.email || session.claims?.sub || 'admin')

    const outcome = await transactionalQuery(id, async (q) => {
      // Every refusal below rolls the transaction back before answering, so a
      // rejected edit leaves nothing half-written.
      const abort = async (error, status = 400) => {
        await q('ROLLBACK')
        return { error, status }
      }

      const { rows: orderRows } = await q(
        `SELECT id, order_id, status, cycle_id, member_id, source, payment_option, total_amount
           FROM public.exhibition_orders
          WHERE id = $1
          FOR UPDATE`,
        [id]
      )
      const order = orderRows[0]
      if (!order) return abort('Order not found', 404)
      if (String(order.status) !== 'Pending') {
        return abort('Only pending orders can be edited. Cancel this one and raise a new order.', 409)
      }

      const { rows: oldLines } = await q(
        `SELECT id, vendor_id, product_id, product_name, sku, unit, vendor_price, final_price, qty, amount, note
           FROM public.exhibition_order_lines
          WHERE order_id = $1
          ORDER BY id
          FOR UPDATE`,
        [id]
      )
      if (!oldLines.length) return abort('This order has no items to edit.', 409)

      // A paid payable locks the order: changing it would leave the payout
      // disagreeing with the order, so refuse before touching anything.
      const { rows: payRows } = await q(
        `SELECT id, vendor_id, paid FROM public.exhibition_vendor_payment_status WHERE order_id = $1`,
        [id]
      )
      if (payRows.some((p) => p.paid)) {
        return abort('A payout for this order is already marked paid, so its items can no longer change.', 409)
      }

      const { rows: cycleRows } = await q(
        `SELECT id, status, loan_interest_rate_pct, exh_loan_cap_include_interest
           FROM public.exhibition_cycles
          WHERE id = $1`,
        [order.cycle_id]
      )
      const cycle = cycleRows[0]
      if (!cycle) return abort('Exhibition season not found', 404)
      if (String(cycle.status) !== 'active') {
        return abort('This exhibition season is closed; its orders can no longer be edited.', 409)
      }

      const oldPayment = String(order.payment_option || 'Savings')

      const byLineId = new Map(oldLines.map((l) => [Number(l.id), l]))
      const standsOnOrder = [...new Set(oldLines.map((l) => Number(l.vendor_id)).filter((n) => n > 0))]

      const rows = []
      for (const item of items) {
        const source = item.lineId ? byLineId.get(Number(item.lineId)) : null
        const vendorId =
          Number(item.vendorId || source?.vendor_id || (standsOnOrder.length === 1 ? standsOnOrder[0] : 0)) || 0
        if (!vendorId) return abort(`Choose the stand for “${item.name}”.`, 400)

        // A catalogue line keeps its product, SKU and unit wherever the desk
        // only changes quantity or price. Hiding the price would silently move
        // the stand's payout, so when the price does change the stand's price
        // follows it.
        const sourcePrice = source ? Number(source.final_price ?? source.vendor_price ?? 0) : null
        const vendorPrice = source && sourcePrice === item.price ? Number(source.vendor_price ?? item.price) : item.price

        rows.push({
          vendor_id: vendorId,
          product_id: source?.product_id ?? null,
          product_name: item.name,
          sku: source?.sku || '',
          unit: source?.unit || 'each',
          vendor_price: vendorPrice,
          final_price: item.price,
          qty: item.qty,
          amount: item.qty * item.price,
          note: item.note || source?.note || '',
        })
      }

      const vendorIds = [...new Set(rows.map((r) => r.vendor_id))]
      const { rows: knownVendors } = await q(
        `SELECT id FROM public.exhibition_vendors WHERE id = ANY($1::bigint[])`,
        [vendorIds]
      )
      const knownIds = new Set(knownVendors.map((v) => Number(v.id)))
      if (vendorIds.some((v) => !knownIds.has(Number(v)))) return abort('That vendor stand no longer exists.', 400)

      const oldPrincipal = oldLines.reduce((sum, l) => sum + Number(l.amount || 0), 0)
      const oldTotal = Number(order.total_amount || 0)
      const ratePct = paymentOption === 'Loan' ? Math.max(0, Number(cycle.loan_interest_rate_pct ?? 0)) : 0
      const newPrincipal = rows.reduce((sum, r) => sum + r.amount, 0)
      const interest = Math.round((newPrincipal * ratePct) / 100)
      const newTotal = newPrincipal + interest

      // Cash reserves nothing; Savings reserves its total; Loan reserves the
      // total (or the principal when the season excludes interest from the cap).
      // An edit that stays on its method only has to clear the increase.
      const includeInterest = cycle.exh_loan_cap_include_interest !== false
      const capOf = (pay, p, t) => (pay === 'Loan' ? (includeInterest ? t : p) : pay === 'Savings' ? t : 0)
      let delta = 0
      let needsCheck = true
      if (oldPayment !== paymentOption) {
        // A switch moves the order into the other pool, so it carries its new
        // method and total before the check. The member's room is then read with
        // this order already counted — otherwise turning the member's own loan
        // order into a Savings one would be refused for the loan it is shedding,
        // and a switch paid from savings into a loan would be measured against
        // the savings pool it is leaving.
        await q(
          `UPDATE public.exhibition_orders SET payment_option = $2, total_amount = $3 WHERE id = $1`,
          [id, paymentOption, newTotal]
        )
      } else {
        delta = capOf(paymentOption, newPrincipal, newTotal) - capOf(paymentOption, oldPrincipal, oldTotal)
        needsCheck = delta > 0
      }
      if (needsCheck) {
        const { rows: exposureRows } = await q(
          `SELECT public.check_exhibition_exposure_atomic($1, $2, $3, $4) AS e`,
          [order.member_id, paymentOption, delta, order.cycle_id]
        )
        const exposure = exposureRows[0]?.e
        if (!exposure?.ok) {
          return abort(exposure?.error || 'This edit would exceed the member’s limit.', 400)
        }
      }

      // Stock follows the saved quantities: the old lines give their units
      // back, the new lines take theirs. A catalogue line the desk leaves alone
      // nets to zero, so an edit only moves what actually changed.
      try {
        await releaseStock(q, oldLines)
        await q(`DELETE FROM public.exhibition_order_lines WHERE order_id = $1`, [id])
        for (const row of rows) {
          await q(
            `INSERT INTO public.exhibition_order_lines
               (order_id, vendor_id, product_id, product_name, sku, unit, vendor_price, final_price, qty, amount, note)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              id,
              row.vendor_id,
              row.product_id,
              row.product_name,
              row.sku,
              row.unit,
              row.vendor_price,
              row.final_price,
              row.qty,
              row.amount,
              row.note,
            ]
          )
        }
        await reserveStock(q, rows)
      } catch (stockErr) {
        const msg = String(stockErr?.message || '')
        if (/stock|oversell|quantity/i.test(msg)) {
          return abort('There is not enough stock left for one of these items.', 400)
        }
        throw stockErr
      }

      const totals = await recalcOrderTotals(q, id, paymentOption, ratePct)

      await q(
        `UPDATE public.exhibition_orders
            SET payment_option = $2,
                last_edited_at = NOW(),
                last_edited_by_role = 'admin',
                last_edited_by_code = $3,
                edit_count = COALESCE(edit_count, 0) + 1,
                updated_at = NOW()
          WHERE id = $1`,
        [id, paymentOption, actor]
      )

      // A line added from a stand that had nothing on this order needs its own
      // payable row before the per-stand totals are written.
      await q(
        `INSERT INTO public.exhibition_vendor_payment_status (cycle_id, vendor_id, order_id, amount, paid)
         SELECT $1, s.vendor_id, $2, s.amount, FALSE
           FROM (SELECT vendor_id, COALESCE(SUM(amount), 0)::bigint AS amount
                   FROM public.exhibition_order_lines
                  WHERE order_id = $2
                  GROUP BY vendor_id) s
          WHERE NOT EXISTS (
            SELECT 1 FROM public.exhibition_vendor_payment_status p
             WHERE p.order_id = $2 AND p.vendor_id = s.vendor_id
          )`,
        [order.cycle_id, id]
      )
      await syncVendorPayables(q, id)

      await q('COMMIT')

      return {
        ok: true,
        order_id: order.order_id,
        total: Number(totals.total),
        principal: Number(totals.principal),
        interest: Number(totals.total) - Number(totals.principal),
        payment_option: paymentOption,
        stands: vendorIds.length,
      }
    })

    if (outcome?.error) {
      return NextResponse.json({ ok: false, error: outcome.error }, { status: outcome.status || 400 })
    }

    await logExhibitionAudit([id], {
      action: 'Order edited',
      actorType: 'admin',
      actorLabel: 'System admin',
      note: `Updated at the admin desk · ${outcome.stands} stand${outcome.stands === 1 ? '' : 's'} · ${outcome.payment_option}`,
    })

    return NextResponse.json(outcome)
  } catch (e) {
    const code = String(e?.code || '')
    if (code === '42703' || code === 'PGRST204') {
      return NextResponse.json(
        { ok: false, error: 'The counter-invoice migration has not been applied yet (migrations/exhibition-counter-invoices.sql).' },
        { status: 500 }
      )
    }
    return NextResponse.json({ ok: false, error: e.message || 'Failed to update the order' }, { status: 500 })
  }
}
