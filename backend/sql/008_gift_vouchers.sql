-- ============================================================
-- 008: Digital gift vouchers
-- ============================================================
-- A customer asks for a voucher on the website; staff call them, take the
-- payment by hand, and only then issue the voucher. So a row starts life as
-- a REQUEST and becomes a voucher (with a code and an expiry date) the
-- moment staff confirm the payment.
--
--   requested -> contacted -> issued -> redeemed
--        |            |          |
--        +------------+----------+--> cancelled
--
-- "Expired" is not stored: an issued voucher whose expires_on has passed is
-- expired. Nothing has to run at midnight to keep that true.
--
-- Prices are frozen. Each selected service is copied into
-- gift_voucher_items with the name and price it had at request time, and
-- the totals live on the voucher row, so a later price change or rename
-- never alters what a voucher says or what was paid for it.
--
-- Apply:  psql "$DATABASE_URL" -f backend/sql/008_gift_vouchers.sql
-- Then:   cd backend && npx prisma generate
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. Types
-- ------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'gift_voucher_status') THEN
        CREATE TYPE gift_voucher_status AS ENUM ('requested', 'contacted', 'issued', 'redeemed', 'cancelled');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'gift_voucher_recipient') THEN
        -- Who the finished voucher is sent to.
        CREATE TYPE gift_voucher_recipient AS ENUM ('buyer', 'recipient');
    END IF;
END
$$;

-- Request references: GV-2026-000001. One sequence for all years; the year
-- in the reference is only there to make it readable on the phone.
CREATE SEQUENCE IF NOT EXISTS gift_voucher_reference_seq;

-- ------------------------------------------------------------
-- 2. Vouchers
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gift_vouchers (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    request_reference   VARCHAR(20) UNIQUE,
    status              gift_voucher_status NOT NULL DEFAULT 'requested',

    buyer_name          VARCHAR(100) NOT NULL,
    buyer_phone         VARCHAR(20)  NOT NULL,
    buyer_email         VARCHAR(255),
    recipient_name      VARCHAR(100) NOT NULL,
    recipient_phone     VARCHAR(20)  NOT NULL,
    recipient_email     VARCHAR(255),
    message             TEXT,
    deliver_to          gift_voucher_recipient NOT NULL,

    -- Frozen at request time, see the header.
    subtotal_amount     NUMERIC(10, 2) NOT NULL,
    discount_percent    NUMERIC(5, 2)  NOT NULL,
    discount_amount     NUMERIC(10, 2) NOT NULL,
    total_amount        NUMERIC(10, 2) NOT NULL,

    -- Set together when staff confirm the payment.
    code                VARCHAR(20) UNIQUE,
    issued_at           TIMESTAMP,
    expires_on          DATE,
    issued_by           UUID REFERENCES staff(id) ON DELETE SET NULL,
    payment_method      VARCHAR(30),
    payment_reference   VARCHAR(100),

    contacted_at        TIMESTAMP,
    -- Last time the voucher was sent (email or WhatsApp).
    sent_at             TIMESTAMP,
    redeemed_at         TIMESTAMP,
    redeemed_by         UUID REFERENCES staff(id) ON DELETE SET NULL,
    cancelled_at        TIMESTAMP,
    cancellation_reason TEXT,
    staff_notes         TEXT,

    created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT gift_vouchers_message_length CHECK (message IS NULL OR char_length(message) <= 500),
    CONSTRAINT gift_vouchers_amounts_valid CHECK (
        subtotal_amount > 0
        AND discount_amount >= 0
        AND total_amount = subtotal_amount - discount_amount
    ),
    -- An issued (or later redeemed) voucher always has its code and expiry.
    CONSTRAINT gift_vouchers_issued_has_code CHECK (
        status NOT IN ('issued', 'redeemed')
        OR (code IS NOT NULL AND issued_at IS NOT NULL AND expires_on IS NOT NULL)
    ),
    CONSTRAINT gift_vouchers_redeemed_has_time CHECK (status <> 'redeemed' OR redeemed_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_gift_vouchers_status ON gift_vouchers(status);
CREATE INDEX IF NOT EXISTS idx_gift_vouchers_created ON gift_vouchers(created_at);
CREATE INDEX IF NOT EXISTS idx_gift_vouchers_buyer_phone ON gift_vouchers(buyer_phone);
CREATE INDEX IF NOT EXISTS idx_gift_vouchers_recipient_phone ON gift_vouchers(recipient_phone);

COMMENT ON TABLE gift_vouchers IS
    'Gift voucher requests and the vouchers issued from them. A row is only a voucher (code, expiry) once staff have confirmed the payment.';

-- ------------------------------------------------------------
-- 3. Services on a voucher (frozen copies)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gift_voucher_items (
    gift_voucher_id  UUID NOT NULL REFERENCES gift_vouchers(id) ON DELETE CASCADE,
    treatment_id     UUID NOT NULL REFERENCES treatments(id) ON DELETE RESTRICT,
    treatment_name   VARCHAR(100) NOT NULL,
    price            NUMERIC(10, 2) NOT NULL CHECK (price >= 0),
    duration_minutes INT NOT NULL,
    display_order    INT NOT NULL DEFAULT 0,
    PRIMARY KEY (gift_voucher_id, treatment_id)
);

CREATE INDEX IF NOT EXISTS idx_gift_voucher_items_treatment ON gift_voucher_items(treatment_id);

-- ------------------------------------------------------------
-- 4. History: who did what, for money handled by hand
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gift_voucher_events (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    gift_voucher_id UUID NOT NULL REFERENCES gift_vouchers(id) ON DELETE CASCADE,
    staff_id        UUID REFERENCES staff(id) ON DELETE SET NULL,
    -- requested | contacted | issued | sent_email | sent_whatsapp | redeemed | cancelled | note
    action          VARCHAR(30) NOT NULL,
    notes           TEXT,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gift_voucher_events_voucher ON gift_voucher_events(gift_voucher_id, created_at);

-- ------------------------------------------------------------
-- 5. Triggers
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_gift_voucher_reference()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.request_reference IS NULL THEN
        NEW.request_reference := 'GV-' || TO_CHAR(COALESCE(NEW.created_at, CURRENT_TIMESTAMP), 'YYYY')
            || '-' || LPAD(nextval('gift_voucher_reference_seq')::TEXT, 6, '0');
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_gift_voucher_reference ON gift_vouchers;
CREATE TRIGGER set_gift_voucher_reference BEFORE INSERT ON gift_vouchers
    FOR EACH ROW EXECUTE FUNCTION set_gift_voucher_reference();

-- update_updated_at_column() comes from 001_base_schema.sql.
DROP TRIGGER IF EXISTS update_gift_vouchers_updated_at ON gift_vouchers;
CREATE TRIGGER update_gift_vouchers_updated_at BEFORE UPDATE ON gift_vouchers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
