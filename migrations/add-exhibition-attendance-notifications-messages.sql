-- Exhibition attendance, staff/vendor notifications, and vendor↔member chat.
--
-- Three desks that had nowhere to put their data:
--
--   exhibition_attendance   A vendor's raffle entry at the stand: how the
--                           exhibition felt, the raffle item they are
--                           submitting, and its photo. The vendor submits; the
--                           admin confirms, which is what thanks the vendor.
--
--   notifications           One inbox for every desk (admin, vendor, member)
--                           so an approval or a confirmation reaches the person
--                           who has to act on it. dedupe_key makes writing the
--                           same event twice a no-op — the order endpoints are
--                           idempotent and are called again on retries.
--
--   exhibition_messages     A member and the vendor they are buying from can
--                           talk without leaving the market: the member asks,
--                           the vendor answers, both read it later.
--
-- Run with:  node scripts/apply-exhibition-attendance-notifications.mjs
-- (or:  psql $DATABASE_URL -f migrations/add-exhibition-attendance-notifications-messages.sql)

BEGIN;

CREATE TABLE IF NOT EXISTS exhibition_attendance (
  id BIGSERIAL PRIMARY KEY,
  vendor_id BIGINT NOT NULL REFERENCES exhibition_vendors(id) ON DELETE CASCADE,
  cycle_id INTEGER NULL,
  experience TEXT NOT NULL DEFAULT '',
  raffle_item TEXT NOT NULL DEFAULT '',
  photo_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Confirmed')),
  confirmed_at TIMESTAMPTZ,
  confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS exhibition_attendance_cycle_status_idx
  ON exhibition_attendance (cycle_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS exhibition_attendance_vendor_idx
  ON exhibition_attendance (vendor_id, created_at DESC);

-- One inbox for the three desks. audience_id is '' for the admin desk, the
-- vendor id as text for a stand, and the member id for a member.
CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  audience TEXT NOT NULL CHECK (audience IN ('admin', 'vendor', 'member')),
  audience_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  href TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL UNIQUE,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS notifications_inbox_idx
  ON notifications (audience, audience_id, created_at DESC);

CREATE INDEX IF NOT EXISTS notifications_unread_idx
  ON notifications (audience, audience_id)
  WHERE read_at IS NULL;

CREATE TABLE IF NOT EXISTS exhibition_messages (
  id BIGSERIAL PRIMARY KEY,
  vendor_id BIGINT NOT NULL REFERENCES exhibition_vendors(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  sender_role TEXT NOT NULL CHECK (sender_role IN ('vendor', 'member')),
  body TEXT NOT NULL,
  vendor_read_at TIMESTAMPTZ,
  member_read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS exhibition_messages_thread_idx
  ON exhibition_messages (vendor_id, member_id, created_at);

CREATE INDEX IF NOT EXISTS exhibition_messages_member_idx
  ON exhibition_messages (member_id, created_at DESC);

COMMIT;

-- The raffle eligibility check sums one member's confirmed spend in a season on
-- every confirmation, so the index it needs is created here rather than left to
-- the planner on the day.
CREATE INDEX IF NOT EXISTS exhibition_orders_member_cycle_status_idx
  ON exhibition_orders (member_id, cycle_id, status);
