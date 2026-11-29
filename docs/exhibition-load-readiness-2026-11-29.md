# Exhibition day — what to test for speed, smoothness and stress

Written for the stand-by engineer on 29 Nov 2026, the night before the market
opens. Everything here is a test to run against the deployed app, in the order
that finds the worst problems first. "Fix" notes say what to change if the test
fails; nothing in this file has been load-tested — it is the plan, not a result.

## 1. The path every member walks (test this first)

| Step | How to test | What "good" looks like | If it fails |
| --- | --- | --- | --- |
| Sign in | 20 members in parallel via script | < 1.5s p95, no 5xx | Check `/api/auth/*` limits and DB pool |
| Catalogue | `GET /api/exhibition/products?cycle_id=1` × 50 concurrent | < 800ms p95, images lazy-loaded | Cache the catalogue for 30–60s; it changes rarely |
| Add to cart | 10 members tapping fast | Cart writes stay under 100ms | Cart is local + a light POST; check payload size |
| Checkout | 30 parallel `POST /api/exhibition/orders` on **different** products | Every order gets a number, no duplicate ids, stock never negative | The RPC locks per product; watch `deadlock detected` in logs |
| Confirm | 20 parallel `POST /api/exhibition/orders/confirm` | Idempotent (second tap = success, no duplicate notification) | Notifications are deduped by key; a duplicate means the key lost a field |

The atomic functions to watch in `pg_stat_activity` during the checkout test:
`create_exhibition_order_atomic`, `check_exhibition_exposure_atomic`.

## 2. Concurrency and correctness under load

1. **Oversell**: 20 members buy the last 5 units of one product at once. Exactly
   5 orders may succeed; the rest must get the "sold out" error, not a 500.
2. **Loan room**: two loan orders from one member at the same time. The second
   must see the first's exposure (the member row is locked) and be refused if it
   does not fit. Test with a member near their ceiling, e.g. E00071
   (₦5,000,000 left after the fix).
3. **Cap arithmetic**: re-run the Checker for E00071, E00072, A25862, R00064,
   P07230 and compare against the figures in the commit message of the
   `min(savings × 5, global limit)` fix.
4. **Duplicate submit**: double-click checkout. One order, one admin
   notification (dedupe key `order:<id>:pending:admin`).

## 3. What the desks see

- Admin inbox: place an order, approve it, confirm it — each step must produce
  exactly one toast at the right desk.
- Vendor inbox: the same order must notify **every** stand in it, once each.
  A stand not in the order must not receive it.
- Messages: member → vendor and vendor → member; unread badges clear when the
  thread is opened; a member with no purchase cannot open a thread.
- Attendance: submit from the vendor portal with a 3–4MB phone photo; confirm
  from the admin desk; the vendor must get the thank-you toast exactly once.
- Raffle: confirm enough spend for one member to cross ₦1,000,000 and check the
  ticket notification appears once, not once per order.

## 4. Database checks (run during the load test)

```sql
-- Slowest statements right now
select query, calls, mean_exec_time, total_exec_time
from pg_stat_statements order by total_exec_time desc limit 20;

-- Locks blocking checkout
select pid, wait_event_type, wait_event, left(query, 80)
from pg_stat_activity where state <> 'idle' order by query_start;

-- Table bloat / seq scans on the hot tables
select relname, seq_scan, idx_scan, n_live_tup
from pg_stat_user_tables
where relname in ('exhibition_orders','exhibition_order_lines','exhibition_products','members','notifications');
```

Indexes that matter on the day: `exhibition_order_lines(vendor_id)`,
`exhibition_orders(member_id, cycle_id, status)`, `exhibition_products(cycle_id, status)`,
`notifications(audience, audience_id, created_at)`.

## 5. Client-side smoothness

- Polling: the member status watchers are 30s (busy) / 5min (idle) and paused in
  a hidden tab; the desk toasters are 25s; an open chat thread is 8s. Confirm
  none of them keeps a background tab busy.
- Images: product photos should be served through `thumbUrl(...)`, not the
  original file. A catalogue page transferring > 5MB of images is a bug.
- First load on a phone: Lighthouse mobile, cold cache. Target LCP < 2.5s; the
  catalogue and the cart are the only pages that must be fast.
- Lists: the admin queue pages must page (limit/offset) rather than fetch
  everything; check the network tab for a 200-row response.

## 6. Failure behaviour (this is what "stress absorbing" means)

- Kill the database connection for 10s during checkout: the member must get a
  retryable error, never a half-written order (the RPC is one transaction).
- Return 500 from the notification insert: the order must still succeed (the
  notify helper swallows its own failure).
- Photo storage down: attendance submit must say so plainly, not hang.
- Slow network (Chrome "Slow 3G"): the confirm button must disable while in
  flight and re-enable on failure; double taps must not double-confirm.

## 7. Things deliberately left for after tomorrow

- A bell/inbox panel for the admin and vendor desks (today they get toasts;
  the rows are already stored in `notifications`, so the panel is UI only).
- Message attachments, typing indicators and push — polling is enough for one
  market day.
- Caching the catalogue and the checker summary at the CDN edge.
