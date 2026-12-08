# Membership billing

Built December 2026, before choosing a payment processor. **Test mode only, visible to the owner only.** It takes no
money, stores no card details and does not change anyone's trading access.

| Part | Where |
|---|---|
| Rules, data and permissions | `supabase/migrations/20261206100000_billing_subscriptions.sql` |
| Billing page | `billing.html`, `assets/js/billing.js` |
| Monthly outcomes page | `outcomes.html` |
| Written notices | `billing_*` rows in `email_templates`, sent by `email-outbox` |
| Hourly job | `ipfx-billing-due` (reminders, ending cancelled memberships, test renewals) |
| Tests | `tests/billing-subscriptions.test.mjs` |

## Connecting a payment processor

Stripe lists funded prop trading as a prohibited business, so the older Stripe test checkout is not a route to going
live without Stripe's written approval. Ask each candidate processor in writing, describing the business exactly.

Choose one that offers: a hosted payment page (card numbers never touch IPFX), recurring payments, signed webhooks, an
API to cancel and refund, and a hosted "update payment method" page.

Then build two small edge functions.

**1. `billing-checkout`** (signed-in user). The page already calls `billing_subscribe`, which with a real provider
creates a `pending` membership and charges nothing. This function takes that membership id, reads its price from the
database (never from the browser), creates the processor's hosted checkout with the id as the reference, and returns
the address to send the customer to.

**2. `billing-webhook`** (processor only). Verify the signature first. Then translate each message into one call:

```
billing_apply_provider_event(provider, processor_event_id, type, membership_id,
  {amount_minor, currency, payment_ref, customer_ref, subscription_ref, reason})
```

`type` is `payment_succeeded`, `payment_failed`, `cancelled`, `refunded` or `disputed`. Repeats are ignored, a wrong
amount is refused, and money taken after a cancellation is marked for refund.

**3. Act on `provider_action_due`.** When a customer cancels, resumes or takes a cooling-off refund, the membership is
flagged (`cancel_at_period_end`, `resume`, `cancel_now`, `cancel_and_refund`). The adapter must tell the processor and
then clear `provider_action_due`. Do this straight away from the page, with a scheduled retry. The owner tools show the
number waiting; it must be zero. **Do not go live without this: it is what stops a cancelled customer being charged.**

**4. Page changes:** send `pending` memberships to `billing-checkout`; add an "Update payment method" button for
`past_due` that opens the processor's hosted page.

**5. Switch on** (one deliberate database change; the page cannot do it):

```sql
update public.billing_plans set provider = '<name>', terms_version = '<published version>', is_public = true
 where code = 'infinity_monthly';
```

Test memberships should be ended first. To publish the outcomes page: set `outcomes_public = true`, run
`grant execute on function public.get_programme_outcomes() to anon;`, remove its `noindex` tag and let it load without
signing in.

## Comeback fee waiver

Traders sent the December 2026 inactivity email who open a trade on an Infinity challenge (not practice) after it and
before 1 January 2027 pay nothing for the **first 3 months of the new fee**. It ends early if they fail a challenge
after earning it (`20261208100000_fee_waiver_2027.sql`, `20261208110000_fee_waiver_three_months.sql`).

- `fee_waiver_offers` holds who was offered it (reported by the Oracle sender), when they qualified and when it ended.
- A trigger refuses a new membership while it runs (`FEE_WAIVED`), so no checkout can start.
- **When billing is switched on, set `billing_plans.fee_starts_at`.** The 3 months count from it; while empty, the
  waiver never runs out.
- **Anything added later that charges, or limits access for not paying, must check `fee_waived(user_id)`.**
- Account erasure must delete the person's row.

## Before real money

- Subscription terms published. Terms 2.6 say Infinity entry is free (clauses 4.6 and 6.1).
- The trader's geographic address added to the key facts (`billing_key_info`).
- A decision on people who already joined for free. Never start charging an existing user without their agreement.
- Decide what the membership unlocks, and build that check. Nothing is gated today.
- Account deletion must cancel a live membership first.
- VAT and tax position checked.

## UK subscription rules

The new regime under the Digital Markets, Competition and Consumers Act 2024 has been announced for January 2027; the
commencement order had not been seen when this was written, so check before relying on the date. Draft regulations were
laid in October 2026. What the build already does:

| Requirement (as drafted) | How |
|---|---|
| Key facts together, just before agreeing | "Before you subscribe" |
| Express acknowledgement of the payment obligation | First tick box and the button wording |
| Reminder at least once every six months | Before every renewal |
| 14-day cooling-off after joining | Self-service, with refund |
| Easy online exit | Two clicks, no questions first |
| Written notices the customer keeps | Email for joining, renewal, cancellation, refund |

This is not legal advice. Have the terms and the wording checked before charging.
