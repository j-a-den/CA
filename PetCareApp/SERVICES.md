# Pet care services

Run commands from `PetCareApp`:

```powershell
node app.js
npm.cmd test
npm.cmd run test:integration
```

The app now uses `Petcare_CA1` by default. The current local database already contains the required six tables. For a fresh database, import `Petcare_CA1.sql` first. That script drops and recreates its tables; do not import it over data you want to retain. The original SQL files and existing table structures have not been modified.

Database connection settings support `DB_HOST`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME`, with the existing local credentials retained as defaults. Appointment inputs and database sessions use Singapore time (UTC+08:00).

Customers use Services → My Cart → Checkout. Select a future date and a whole start hour for each cart item at checkout. Opening hours are 9am to 6pm Singapore time; starts must have minutes 00 and the complete session must finish by 6pm (a 60-minute service can start no later than 5pm). End times and prices are calculated from current service data. Checkout is atomic, rejects overlapping appointments for the same pet, and prevents replaying purchased cart rows. If prices or durations change, reload checkout to review them. New bookings are pending until Stripe confirms their card payment through a signed webhook. Payment is collected only in Stripe test mode.

My Invoices lists one invoice per paid booking, including completed and cancelled bookings, and preserves the existing legacy invoices. Invoice amounts and appointment times are saved at checkout. Customer, pet, and service names use current data. The schema has no checkout grouping or invoice snapshots. Deleting a user or pet cascades to its booking/invoice history under the existing foreign keys.

Admins use Manage Services and All Bookings. Services without bookings can be deleted; services with bookings are archived instead. Archived services cannot be checked out. Admins can change paid and legacy bookings to pending, confirmed, completed, or cancelled. New unpaid bookings cannot be manually confirmed/completed; admins can close the entire unpaid checkout safely through Stripe. The current status is selected in each dropdown; submitting it leaves the booking unchanged. Stale forms are rejected if another admin has changed the booking. Restoring a cancelled booking rechecks the existing shared schedule to prevent overlapping bookings. Cancelling preserves the invoice and its Paid designation; refunds are outside this implementation.

Public signup creates customer accounts only. Existing administrator accounts remain administrators. All new mutations have CSRF checks, and customer queries are scoped to the logged-in user.

Models own SQL and transactional checkout, controllers handle requests, routes apply authorization, and EJS views render pages. New feature routes are registered in `routes/serviceRoutes.js`.

The integration test creates a uniquely named `petcare_test_*` database, loads the schema there, exercises models and HTTP checkout, and drops only that temporary database. It requires a MySQL account permitted to create/drop that test database. It never resets the application database.

## Daily completed-booking revenue

The Admin Dashboard shows daily revenue and completed-booking count, defaulting to today in Singapore time. Select an appointment date to view another day, or use Today to reset. Only bookings currently marked completed are counted, using their saved booking prices. Stripe-linked bookings must have a paid payment; legacy bookings with NULL payment_id retain the earlier assumed-paid treatment. Pending, confirmed, cancelled, and unpaid Stripe bookings are excluded.

The summary uses the scheduled appointment date, not the date an admin changed its status. Status changes can change historical totals. The contributing-bookings link opens the existing booking list filtered to the same date and completed status. Empty days show $0.00; database failures show an error instead of a zero total. No schema migration is needed.

## Stripe test-mode card checkout and ngrok

No additional database structure is required. Use the approved CA2 schema already applied to Petcare_CA1; do not rerun the destructive CA1 bootstrap on existing data. New bookings share one payments row per Checkout attempt. Existing bookings keep NULL payment_id and are labelled as legacy, payment assumed made.

The local .env is ignored by Git. It contains the existing database settings and a generated session secret. Configure these values locally and restart the app after editing them:

- STRIPE_SECRET_KEY: your test secret key (sk_test_...). Live keys are rejected.
- STRIPE_WEBHOOK_SECRET: the signing secret (whsec_...) for your registered test endpoint.
- APP_BASE_URL: your fixed ngrok HTTPS origin, without a path.
- SESSION_SECRET and DB_HOST / DB_USER / DB_PASSWORD / DB_NAME: local configuration.

.env.example contains placeholders only. Never paste keys into chat, commit .env, or put secrets into browser code. Hosted Checkout handles card numbers and CVCs; the application does not collect or store them. A publishable key is not required for this server-created hosted redirect flow.

### Start the app and tunnel

Run these in separate terminals from PetCareApp:

~~~powershell
node app.js
~~~

~~~powershell
npm.cmd run tunnel
~~~

The tunnel command reads APP_BASE_URL and forwards that domain to port 3000. Install ngrok and authenticate it locally with your account's authtoken if not already configured. Open the ngrok application URL and log in there for the entire checkout flow; switching between localhost and ngrok during checkout changes the browser's session cookie.

In Stripe test mode, register APP_BASE_URL plus /webhooks/stripe. The alias /payments/webhook is also supported for the endpoint already configured for this project. Use snapshot events with API version 2026-11-18.endive, matching the pinned Stripe client. Subscribe to checkout.session.completed, checkout.session.expired, and payment_intent.payment_failed. Copy that endpoint's signing secret into .env; a Stripe CLI signing secret is not interchangeable with it.

### Customer and admin behaviour

Checkout validates prices/ownership/availability and moves cart items into pending bookings in one transaction. The payment total is the sum of the saved booking prices in SGD, with card-only Stripe Checkout. A single checkout supports up to 100 appointments and totals from SGD 0.50 to SGD 999,999.99. Standalone zero-price checkouts do not silently bypass payment verification.

Appointments must be at least 32 minutes away. Stripe Sessions expire after 31 minutes; pending bookings reserve their slots until the Session has safely expired. Availability checks enforce whole-hour starts and a finish by 6pm Singapore time. The startup/minutely reconciliation task recovers interrupted Session creation and releases verified expired reservations. It does not mark a payment paid by visiting a return URL or querying status.

The customer is redirected to Stripe. Only a signed, validated successful-payment webhook marks the payment paid, sets payment_date, and confirms the linked pending bookings together. The return page is read-only and may show awaiting confirmation until the webhook finishes. My Payments offers status, resume, retry, close-unpaid-checkout, and invoice links. Invoices are one per booking and appear only after successful payment; their invoice date uses payment_date. Legacy invoice dates and access are preserved.

A card decline leaves reservations pending while the open Session allows another card attempt. A closed or expired Session releases its pending bookings. A later retry rechecks future times, pet ownership, active services and availability, creates a new payment attempt, and relinks the same booking IDs without making duplicate appointments. Historical failed payments are retained; this minimal schema keeps only the current booking-to-payment link. Current payment references are Stripe Checkout Session IDs (cs_test_...), rather than the illustrative PaymentIntent IDs in the original CA2 SQL comments; no column changes were needed.

Cart consumption, database locks, request-specific Stripe idempotency keys, unique Session references, and transactional webhook updates prevent repeated form submissions/events from duplicating bookings or fulfillment. Keys include a fingerprint of the exact request parameters, so a changed expiry or return URL never reuses an incompatible key. A database compare-and-set binds one canonical Checkout Session to the payment; concurrent unused Sessions are expired and never returned to the customer. API timeouts recover existing Sessions through provider metadata. Paid/refunded payments are not overwritten by an old failure event. A paid booking cancellation does not automatically issue a refund. PayNow, live payments, and issuing refunds remain outside this card-only implementation.

### Verification

~~~powershell
npm.cmd test
npm.cmd run test:integration
~~~

Integration tests use uniquely named temporary databases, load CA1 and CA2 there, and mock the Stripe API while verifying real signed webhook requests over HTTP. They do not contact Stripe or reset your application database.

To verify the real ngrok/Stripe connection, stop your own tunnel first and run:

~~~powershell
npm.cmd run verify:webhook
~~~

This probe temporarily serves the application on port 3001 through the configured ngrok domain, adds any missing required subscriptions to the existing test endpoint, creates one unpaid test Checkout Session, expires it, and verifies receipt of Stripe's signed expiry event. It also tests rejection of an unsigned public request. It creates no local bookings and charges no card. It closes its temporary server/tunnel on completion; restart the normal tunnel command for regular use. Port 3000 is left alone.

For a complete browser test, add services and appointments, proceed to Stripe, and use the official successful test card 4242 4242 4242 4242 with a future expiry and any three-digit CVC. The decline card 4000 0000 0000 0002 can be followed by the success card in the same Checkout Session. Confirm that My Payments changes to paid only after webhook delivery, all linked bookings become confirmed, and each invoice is available. Use only Stripe test cards.

If a payment remains awaiting confirmation, check Stripe's webhook delivery log and retry delivery after restoring the tunnel/server. Do not pay again while Stripe already reports completion. Application restarts lose the existing development login session, but payment groups and provider references remain recoverable from My Payments after logging back in.

Official references:
- https://docs.stripe.com/api/checkout/sessions/create
- https://docs.stripe.com/webhooks
- https://docs.stripe.com/testing
- https://ngrok.com/docs/start

## My Bookings

Customers can open My Bookings from the navigation bar or visit `/bookings`. The page shows their own service and pet names, scheduled appointment date and start/end times in Singapore time, saved booking price, and booking status. The status selector supports All statuses, Confirmed, Completed, and Cancelled. All statuses includes pending appointments, with links to the existing payment details.

Upcoming bookings contains pending/confirmed appointments whose end time has not passed, ordered soonest first. An appointment within its scheduled time has an In progress indicator. Past bookings and history contains appointments that have ended, plus completed/cancelled bookings even if scheduled in the future, ordered most recent first. Reaching the end time moves the appointment into history without changing its stored status.

Invoice links follow the existing rules: verified paid/refunded payments with a payment date, or legacy bookings with NULL payment_id. Unpaid Stripe bookings expose their payment-details link instead. The customer ID always comes from the authenticated session; query-string user IDs cannot change ownership. The page is read-only and requires no database migration. Existing My Payments and My Invoices remain available.
