# BookMyShoot Backend (Node + TypeScript + MongoDB)

Express API using Mongoose. It serves the BookMyShoot frontend at `http://localhost:5000/api`.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create `.env` in this folder (copy `.env.example`) and set at least:
   - `MONGODB_URI` (paste your MongoDB connection string)
   - `JWT_SECRET` (long random string)
   - `PORT` (default 5000)
   - `CLIENT_URL` (comma-separated frontend origins allowed by CORS, e.g. `http://localhost:5173,https://book-my-shoot-theta.vercel.app`; Vercel `*.vercel.app` preview URLs are allowed automatically)
3. Start the API:
   ```bash
   npm run dev
   ```

## Admin access

Admin users are managed in the database. Use your real admin credentials to sign in.

If you need to create/update an admin manually, you can run:

```bash
npm run seed:admin
```

Set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_FIRST_NAME`, and `ADMIN_LAST_NAME` in `.env` before running it.

## Stripe payments

The Stripe secret key is **server-side only** and is read from `STRIPE_SECRET_KEY` (falling back to the existing `API_SECRET_STRIPE` variable). Never expose it to the frontend or commit `.env`.

1. Set `STRIPE_WEBHOOK_SECRET` in `.env` from your Stripe webhook endpoint (or from `stripe listen --forward-to localhost:5000/api/payments/webhook` for local development).
2. Register the webhook endpoint in Stripe Dashboard pointing to `/api/payments/webhook` and subscribe to:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
   - `payment_intent.succeeded`
   - `payment_intent.payment_failed`
3. Payment flow:
   - `POST /api/bookings` creates an `awaiting_payment` booking and a single `pending` Payment row using the package's server-side price.
   - `POST /api/payments/checkout` creates or reuses a Stripe Checkout Session (`{ booking_id }`) and returns `{ url, sessionId }`. Checkout offers **Card** and **UK Bank Transfer** (Stripe `customer_balance` with `gb_bank_transfer`, GBP only), with a card-only fallback if bank transfer is unavailable on the Stripe account.
   - **Billing information:** Checkout always collects a billing address (`billing_address_collection: 'required'`) with `locale: 'en-GB'` and GBP (£) currency, so UK customers see United Kingdom as the default billing country and international customers can select their actual country (never restricted to GB and never assigned a fabricated UK address). Customers may optionally set their own ISO billing country in **Profile → Billing country** (`PATCH /api/auth/profile` with `billing_country`), which is synced to Stripe as `customer.address.country` only (no street/city/postcode invented); `customer_update.address: 'auto'` saves the real address entered at Checkout for future sessions.
   - `POST /api/payments/verify` (`{ session_id }`) verifies the session with Stripe and confirms the booking idempotently. For pending UK Bank Transfers it returns Stripe's bank details and payment reference so they can be displayed to the customer.
   - `GET /api/payments/booking/:bookingId` returns current booking/payment status.
   - `GET /api/payments/:paymentId/bank-instructions` returns Stripe's bank details/payment instructions for a pending bank transfer payment (owner-scoped). Bank transfers are asynchronous: the booking is confirmed only when Stripe reports the funds received via webhook.
   - Webhook events fulfill payments idempotently via atomic database updates; cancelled bookings with in-flight payments are automatically refunded.
   - `POST /api/admin/payments/:id/refund` issues a real Stripe refund before marking the payment and booking refunded.

## Notes

- Uploaded gallery images are stored locally in `uploads/` and served at `/uploads/<filename>`.
- Auth uses JWT (`Authorization: Bearer <token>`).
- API base path: `/api`.
