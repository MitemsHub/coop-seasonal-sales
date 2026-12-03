-- migrations/fix-exhibition-order-number-width.sql
-- Invoice numbers are 'EXH' + the sequence, padded to three digits. PostgreSQL's
-- lpad() TRUNCATES when the string is already longer than the pad width, so the
-- moment exhibition_order_number_seq passed 999 the numbers came back as EXH100,
-- EXH101, … — numbers that were already in use — and every new invoice (vendor
-- stand or admin desk) failed with:
--
--   duplicate key value violates unique constraint "exhibition_orders_order_id_key"
--
-- (to_char(n, 'FM000') does not help either: a value wider than the format
-- overflows to '###'.)
--
-- So the number is the sequence value as plain text, which cannot truncate:
-- EXH1075, EXH1076, … Existing numbers (EXH005 … EXH999) already carry their
-- padding and are left exactly as they are.
--
-- Safe to run more than once.

CREATE SEQUENCE IF NOT EXISTS exhibition_order_number_seq START 1;

-- Never hand out a number that is already taken, even if the sequence lagged
-- behind the table (a re-run of an older migration used to reset it).
SELECT setval(
  'exhibition_order_number_seq',
  GREATEST(
    (SELECT last_value FROM exhibition_order_number_seq),
    COALESCE(
      (SELECT MAX(substring(order_id from 4)::bigint)
         FROM exhibition_orders
        WHERE order_id ~ '^EXH[0-9]+$'),
      0
    )
  ),
  true
);

ALTER TABLE exhibition_orders
  ALTER COLUMN order_id
  SET DEFAULT ('EXH' || nextval('exhibition_order_number_seq')::text);

-- The member checkout still passes an explicit id, so the allocator has to mint
-- the same non-truncating format as the column default.
CREATE OR REPLACE FUNCTION public.next_exhibition_order_id()
RETURNS TEXT
LANGUAGE SQL
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT 'EXH' || nextval('exhibition_order_number_seq')::text
$$;

REVOKE ALL ON FUNCTION public.next_exhibition_order_id() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.next_exhibition_order_id() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.next_exhibition_order_id() FROM authenticated;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.next_exhibition_order_id() TO service_role;
