-- PetCareApp CA2: payment schema migration for the existing CA1 database.
-- Run ONCE against an existing Petcare_CA1 database containing the CA1 tables.
-- This file intentionally does not replay Petcare_CA1.sql, whose DROP TABLE
-- statements would remove existing records. No sample data is inserted here.
-- Only one new table is created, and only service_booking is extended.

USE Petcare_CA1;

CREATE TABLE payments (
  payment_id INT AUTO_INCREMENT PRIMARY KEY,
  amount DECIMAL(10,2) NOT NULL,
  payment_method ENUM('card','paynow') NOT NULL,
  payment_status ENUM('pending','paid','failed','refunded') NOT NULL DEFAULT 'pending',
  provider_reference VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL,
  payment_date DATETIME NULL DEFAULT NULL,
  CONSTRAINT uq_payments_provider_reference UNIQUE (provider_reference),
  CONSTRAINT chk_payments_amount_nonnegative CHECK (amount >= 0)
) ENGINE=InnoDB
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

ALTER TABLE service_booking
  ADD COLUMN payment_id INT NULL DEFAULT NULL,
  ADD INDEX idx_service_booking_payment_id (payment_id),
  ADD CONSTRAINT fk_service_booking_payment
    FOREIGN KEY (payment_id) REFERENCES payments(payment_id)
    ON DELETE RESTRICT
    ON UPDATE CASCADE;

-- Relationship and existing data:
--   Many service_booking rows can reference the same payments row. payment_id
--   is NOT unique on service_booking, so one transaction can cover a whole cart.
--   Existing bookings receive NULL, with all previous column values unchanged.
--   No historic payment rows are fabricated and no booking status is changed.
--   NULL means there is no tracked payment; it does not mean pending or paid.
--   A referenced payment cannot be deleted, preserving its booking association.

-- Guidance for the later Stripe integration (NOT implemented by this script):
--   1. Treat amount as the total agreed price of all linked bookings, in one
--      application-wide currency (SGD for the planned PayNow integration).
--      The requested schema does not contain a currency column.
--   2. Create a pending payment for the chosen card or PayNow method. Store the
--      Stripe PaymentIntent ID, e.g. pi_..., as provider_reference once known.
--      NULL is allowed before Stripe creates the intent; UNIQUE allows multiple
--      NULL references but rejects duplicate non-NULL IDs. References are
--      compared case-sensitively. Do not use an empty string as a missing ID.
--   3. Set payment_date to the successful payment time in Singapore time, only
--      after verified provider confirmation. Leave it NULL for unpaid records;
--      preserve it if a paid payment is later refunded.
--   4. Keep payment_status independent of service_booking.status. A failed
--      payment does not itself change the booking to cancelled or completed.
--      Asynchronous/unconfirmed results remain pending until reconciled.
--   5. When retrying the same Stripe PaymentIntent, reuse its payments row and
--      unique reference. A failed payment can return to pending and then paid;
--      never overwrite a paid/refunded record merely to initiate a retry.
--   6. If a replacement PaymentIntent is necessary, create a NEW pending row
--      with its own reference. After reconciling the previous transaction to
--      prevent duplicate charges, relink the affected unpaid bookings together
--      in a database transaction. Retain the old failed payments row.
--      This minimal schema keeps only the current payment link per booking;
--      it cannot preserve a booking-to-payment relationship for every retry.
--      Stripe retains the underlying PaymentIntent/charge attempt history.
--   7. Derive payment results from verified Stripe events/provider retrieval,
--      not from the customer's redirect alone. Repeated events must not create
--      duplicate payments. Cross-row totals, ownership, and status transitions
--      require validation in the future application integration.
--   8. Store no card numbers, CVVs, card expiry dates, Stripe API keys, or client
--      secrets in this table. Stripe handles sensitive payment details.
--
-- Stripe references for the later integration:
-- https://docs.stripe.com/payments/payment-intents
-- https://docs.stripe.com/payments/paynow/accept-a-payment
