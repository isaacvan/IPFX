// Membership billing page. Every decision is made by the database (see 20261206100000_billing_subscriptions.sql);
// this page only shows it. It never asks for or handles card details.
(() => {
  'use strict';
  const url = 'https://agulweemteoeagscmppy.supabase.co';
  const anon = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFndWx3ZWVtdGVvZWFnc2NtcHB5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjU4MzU0ODIsImV4cCI6MjA4MTQxMTQ4Mn0.I70jN5DCuCn8OtISqvTRzuzGFaYd2pV8vviEED6gFlQ';
  const db = window.supabase.createClient(url, anon);
  const $ = (id) => document.getElementById(id);
  const REASONS = ['Too expensive', 'Not using it enough', 'The rules are too hard', 'Platform problems', 'Taking a break', 'Something else'];
  const ERRORS = {
    NOT_AVAILABLE: 'Membership is not available on this account.',
    ACKNOWLEDGEMENT_REQUIRED: 'Please tick all three boxes.',
    PLAN_CHANGED: 'The price or terms changed. Please check them again.',
    ALREADY_SUBSCRIBED: 'You already have a membership.',
    FEE_WAIVED: 'Your monthly fee is waived until 31 December 2027. There is nothing to pay.',
    COOLING_OFF_OVER: 'The 14-day cooling-off period has ended. You can still cancel at the end of the month.',
    NOTHING_TO_RESUME: 'There is no cancellation to undo.',
    NO_TEST_SUBSCRIPTION: 'Subscribe first (test mode), then try this.',
  };
  let data = null, busy = false;

  const day = (value) => value ? new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '—';
  const money = (minor, currency) => new Intl.NumberFormat('en-GB', { style: 'currency', currency: currency.toUpperCase(), currencyDisplay: 'narrowSymbol' }).format(minor / 100);
  const el = (tag, text) => { const node = document.createElement(tag); node.textContent = text; return node; };
  const show = (id, on) => { $(id).hidden = !on; };

  function flash(text, kind = 'good') {
    const box = $('flash');
    box.replaceChildren();
    if (!text) return;
    const note = el('div', text); note.className = 'banner ' + kind; box.append(note);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function rpc(name, args) {
    const { data: result, error } = await db.rpc(name, args);
    if (error) {
      const code = Object.keys(ERRORS).find((key) => String(error.message).includes(key));
      throw new Error(code ? ERRORS[code] : 'Something went wrong. Nothing was changed. Please try again.');
    }
    return result;
  }

  // One action at a time: a double click must never send two requests.
  async function act(work) {
    if (busy) return;
    busy = true;
    document.querySelectorAll('button').forEach((b) => { b.dataset.was = b.disabled ? '1' : ''; b.disabled = true; });
    try { await work(); }
    catch (error) { flash(error.message, 'bad'); }
    finally {
      document.querySelectorAll('button').forEach((b) => { b.disabled = b.dataset.was === '1'; });
      busy = false;
      syncSubscribeButton();
    }
  }

  function syncSubscribeButton() {
    $('subscribeBtn').disabled = busy || !($('ackPay').checked && $('ackTerms').checked && $('ackStart').checked);
  }

  function renderJoin() {
    const { plan, key_info: facts, subscription: sub } = data;
    $('planName').textContent = plan.name;
    $('planTagline').textContent = plan.tagline;
    $('planPrice').textContent = plan.price_text;
    $('features').replaceChildren(...plan.features.map((f) => el('li', f)));
    $('facts').replaceChildren(...facts.map((f) => {
      const row = document.createElement('div'); row.append(el('dt', f.label), el('dd', f.value)); return row;
    }));
    $('ackPayText').textContent = `I understand I am agreeing to pay ${plan.price_text} today and every month after until I cancel.`;
    $('ackStartText').textContent = `Start my membership now. I understand I still have ${plan.cooling_off_days} days to cancel.`;
    $('paybox').textContent = plan.test_mode
      ? 'Payment step: when a payment partner is connected, card details are entered on their secure page. In test mode this step is skipped.'
      : 'You will enter your payment details on our payment partner\'s secure page. IPFX never sees your card number.';
    $('subscribeBtn').textContent = `Subscribe and pay ${plan.price_text}` + (plan.test_mode ? ' (test)' : '');
    ['ackPay', 'ackTerms', 'ackStart'].forEach((id) => { $(id).checked = false; });
    syncSubscribeButton();
    $('intro').textContent = sub && sub.status === 'cancelled' && sub.started_at
      ? `Your last membership ended on ${day(sub.ended_at)}. No further payments will be taken.`
      : 'Join, pay monthly, and leave whenever you like.';
  }

  function renderManage() {
    const { plan, subscription: sub } = data;
    const cancelling = sub.status === 'active' && sub.cancel_at_period_end;
    const label = sub.status === 'pending' ? ['Waiting for payment', 'warn'] : sub.status === 'past_due' ? ['Payment failed', 'bad']
      : cancelling ? ['Cancelled', 'warn'] : ['Active', 'good'];
    $('mName').textContent = plan.name;
    $('mRef').textContent = sub.reference;
    $('mStatus').textContent = label[0];
    $('mStatus').className = 'pill ' + label[1];
    $('mPrice').textContent = sub.price_text;
    $('mSince').textContent = day(sub.started_at);
    $('mNextLabel').textContent = cancelling ? 'Access ends' : 'Next payment';
    $('mNext').textContent = day(sub.current_period_end);
    $('mSummary').textContent = sub.status === 'pending' ? 'We have not received a payment yet. Nothing has been taken.'
      : sub.status === 'past_due' ? `The last payment of ${sub.price_text} did not go through. Update your payment method, or cancel.`
        : cancelling ? `Cancelled. No more payments will be taken. You keep access until ${day(sub.current_period_end)}.`
          : `Renews on ${day(sub.current_period_end)} for ${sub.price_text}. We email you ${plan.reminder_days} days before.`;
    show('resumeBtn', cancelling);
    show('cancelBtn', !cancelling || sub.in_cooling_off);
    $('cancelBtn').textContent = cancelling ? 'Cancel now and get a refund' : 'Cancel subscription';
    $('mCooling').textContent = sub.in_cooling_off
      ? `Cooling-off: until ${day(new Date(new Date(sub.cooling_off_ends_at).getTime() - 1000))} you can cancel and get ${sub.cooling_off_refund === 'full' ? 'a full refund' : 'a refund for unused time'}.`
      : '';
  }

  function renderHistory() {
    const rows = (list, cells) => list.map((item) => {
      const tr = document.createElement('tr'); tr.append(...cells(item).map((c) => el('td', c))); return tr;
    });
    const words = { succeeded: 'Paid', failed: 'Failed', refund_due: 'Refund on its way', refunded: 'Refunded', disputed: 'Disputed', queued: 'Sending', sending: 'Sending', sent: 'Sent', skipped: 'Not sent' };
    show('historyCard', data.payments.length > 0);
    $('payments').replaceChildren(...rows(data.payments, (p) => [day(p.created_at), (p.kind === 'refund' ? 'Refund' : 'Payment') + (p.test_mode ? ' (test)' : ''),
      p.amount_text, p.period_end ? `${day(p.period_start)} to ${day(p.period_end)}` : '—', p.kind === 'refund' && p.status === 'refunded' ? 'Refunded' : words[p.status] || p.status]));
    show('noticeCard', data.notices.length > 0);
    $('notices').replaceChildren(...rows(data.notices, (n) => [day(n.created_at), n.subject, words[n.status] || n.status]));
  }

  function renderReasons() {
    const sub = data.subscription;
    const left = sub && sub.cancel_requested_at && (sub.cancel_at_period_end || sub.status === 'cancelled');
    show('reasonCard', !!left);
    if (!left) return;
    $('reasons').replaceChildren(...REASONS.map((reason) => {
      const b = el('button', reason); b.className = 'btn'; b.type = 'button';
      b.setAttribute('aria-pressed', String(sub.cancel_reason === reason));
      b.addEventListener('click', () => act(async () => { await rpc('billing_set_cancel_reason', { p_reason: reason }); await load(); }));
      return b;
    }));
  }

  async function renderOwner() {
    show('ownerTools', !!data.owner);
    if (!data.owner) return;
    const { plan } = data;
    $('priceNote').textContent = plan.price_confirmed ? '' : `The price shown (${plan.price_text}) is only an example. Set your own below.`;
    // Not while the owner is typing in the form.
    if (!$('planForm').contains(document.activeElement)) {
      $('fName').value = plan.name; $('fTagline').value = plan.tagline; $('fPrice').value = (plan.price_minor / 100).toFixed(2);
      $('fCurrency').value = plan.currency; $('fReminder').value = plan.reminder_days; $('fRefund').value = plan.cooling_off_refund;
      $('fFeatures').value = plan.features.join('\n');
    }
    const n = await rpc('billing_owner_numbers');
    const rate = n.active_at_month_start ? Math.round(100 * n.ended_this_month / n.active_at_month_start) + '%' : '—';
    const stat = (title, value, hint) => {
      const box = document.createElement('div'); box.className = 'stat';
      box.append(el('span', title), el('b', String(value)));
      if (hint) box.append(el('em', hint));
      return box;
    };
    $('numbers').replaceChildren(
      stat('Paying members', n.active, `${n.cancelling} cancelling`),
      stat('Joined this month', n.joined_this_month),
      stat('Left this month', n.ended_this_month, `monthly loss: ${rate}`),
      stat('Cooling-off refunds', n.cooling_off_this_month),
      stat('Failed payments', n.failed_this_month, `${n.past_due} waiting`),
      stat('Disputes', n.disputes_this_month, 'keep well under 1%'),
      stat('Taken this month', money(n.charged_this_month - n.refunded_this_month, n.currency), `refunds ${money(n.refunded_this_month, n.currency)}`),
      stat('Processor to-do', n.provider_actions_waiting, 'must be 0'));
    const reasons = Object.entries(n.reasons).map(([k, v]) => `${k}: ${v}`).join(', ');
    $('numbersNote').textContent = (n.any_test_data ? 'These include your test activity. ' : '') + (reasons ? `Reasons given for leaving: ${reasons}.` : '');
  }

  async function render() {
    show('loading', false);
    if (!data.allowed) { show('unavailable', true); return; }
    const sub = data.subscription;
    const live = !!sub && sub.status !== 'cancelled';
    show('testBanner', data.plan.test_mode);
    show('join', !live);
    show('manage', live);
    if (live) { $('intro').textContent = 'Your membership, payments and emails.'; renderManage(); } else renderJoin();
    renderReasons();
    renderHistory();
    await renderOwner();
  }

  async function load() {
    data = await rpc('get_my_billing');
    await render();
  }

  $('joinForm').addEventListener('change', syncSubscribeButton);
  $('joinForm').addEventListener('submit', (event) => {
    event.preventDefault();
    act(async () => {
      const { plan } = data;
      const result = await rpc('billing_subscribe', { p_plan: plan.code, p_ack: {
        payment_obligation: $('ackPay').checked, terms: $('ackTerms').checked, start_now: $('ackStart').checked,
        price_minor: plan.price_minor, currency: plan.currency, terms_version: plan.terms_version,
        button: $('subscribeBtn').textContent, user_agent: navigator.userAgent,
      } });
      await load();
      // A browser never marks anything as paid. With a real processor the next step is its hosted payment page.
      if (result.status === 'pending') flash('The payment partner is not connected yet. Nothing has been taken.', 'bad');
      else flash(plan.test_mode ? 'Membership started (test). No money was taken. A confirmation email is on its way.' : 'Welcome. A confirmation email is on its way.');
    });
  });

  // Cancelling is two clicks: "Cancel subscription", then "Yes, cancel".
  $('cancelBtn').addEventListener('click', () => {
    const sub = data.subscription;
    const cancelling = sub.status === 'active' && sub.cancel_at_period_end;
    $('cancelText').textContent = sub.status === 'active' && !cancelling
      ? `No more payments will be taken. You keep access until ${day(sub.current_period_end)}.`
      : sub.status === 'active' ? 'Your membership can also end today, with your refund.'
        : 'It ends now and no payment will be taken.';
    show('confirmCancel', !cancelling);
    show('confirmRefund', sub.in_cooling_off);
    $('confirmRefund').textContent = sub.cooling_off_refund === 'full' ? `End today and refund ${sub.price_text}` : 'End today and refund unused time';
    $('cancelDialog').showModal();
  });
  $('keepBtn').addEventListener('click', () => $('cancelDialog').close());
  $('confirmCancel').addEventListener('click', () => { $('cancelDialog').close(); act(async () => {
    const result = await rpc('billing_cancel');
    await load();
    flash(data.subscription && data.subscription.status === 'active'
      ? `Cancelled. No more payments will be taken. You keep access until ${day(result.access_until)}.`
      : 'Cancelled. No payments will be taken.');
  }); });
  $('confirmRefund').addEventListener('click', () => { $('cancelDialog').close(); act(async () => {
    const result = await rpc('billing_cooling_off_cancel');
    await load();
    flash(`Cancelled. Your refund of ${result.refund_text} is recorded and a confirmation email is on its way.`);
  }); });
  $('resumeBtn').addEventListener('click', () => act(async () => {
    await rpc('billing_resume'); await load(); flash('Your membership continues. Nothing else to do.');
  }));
  document.querySelectorAll('[data-test]').forEach((button) => button.addEventListener('click', () => act(async () => {
    await rpc('billing_owner_test', { p_action: button.dataset.test }); await load(); flash('Done: ' + button.textContent + '.');
  })));
  $('planForm').addEventListener('submit', (event) => {
    event.preventDefault();
    act(async () => {
      await rpc('billing_owner_update_plan', { p_plan: data.plan.code, p_changes: {
        name: $('fName').value.trim(), tagline: $('fTagline').value.trim(), price_minor: Math.round(Number($('fPrice').value) * 100),
        currency: $('fCurrency').value, price_confirmed: true, reminder_days: Number($('fReminder').value), cooling_off_refund: $('fRefund').value,
        features: $('fFeatures').value.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 10),
      } });
      document.activeElement?.blur();
      await load();
      flash('Plan saved.');
    });
  });

  (async () => {
    const { data: auth } = await db.auth.getSession();
    if (!auth.session) { location.replace('/login.html?next=' + encodeURIComponent(location.pathname)); return; }
    await load();
  })().catch((error) => { show('loading', false); flash(error.message, 'bad'); });
})();
