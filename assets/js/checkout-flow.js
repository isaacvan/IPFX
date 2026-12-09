(() => {
  'use strict';
  const url = 'https://agulweemteoeagscmppy.supabase.co';
  const anon = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFndWx3ZWVtdGVvZWFnc2NtcHB5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjU4MzU0ODIsImV4cCI6MjA4MTQxMTQ4Mn0.I70jN5DCuCn8OtISqvTRzuzGFaYd2pV8vviEED6gFlQ';
  const db = window.supabase?.createClient ? window.supabase.createClient(url, anon) : null;
  const $ = id => document.getElementById(id);
  let tier = null, quote = null, stripe = null, elements = null, element = null;
  let checkout = null, generation = 0, busy = false, verifiedEmail = '', existingKyc = false;
  const REQUEST_TIMEOUT_MS = 12000;
  const uploadedFiles = new Map();
  function step(n) {
    document.querySelectorAll('.step-content').forEach(el => el.classList.toggle('active', el.id === 'step' + n));
    document.querySelectorAll('.step').forEach((el, i) => {
      el.classList.toggle('active', i + 1 === n);
      el.classList.toggle('completed', i + 1 < n);
    });
    $('progressFill').style.width = Math.min(100, (n - 1) / 3 * 100) + '%';
    window.scrollTo({top:0, behavior:'auto'});
  }
  function message(text) {
    $('payDemoNotice').textContent = text;
    $('payDemoNotice').style.display = 'block';
  }
  function selectedSku() {
    const card = document.querySelector('.tier-card.selected');
    return card?.dataset.sku || ('trad_' + tier + '_p1');
  }
  const allowedDocumentTypes = new Set(['image/jpeg','image/png','image/webp','image/heic','application/pdf']);
  function validateDocument(file, label) {
    if (!file) throw new Error(label + ' is required.');
    if (file.size > 10 * 1024 * 1024) throw new Error(label + ' must be 10 MB or smaller.');
    if (!allowedDocumentTypes.has(file.type)) throw new Error(label + ' must be JPEG, PNG, WebP, HEIC or PDF.');
  }
  function extensionFor(file) {
    const byMime = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/heic':'heic','application/pdf':'pdf'};
    return byMime[file.type] || 'bin';
  }
  async function uploadVerificationDocuments(user) {
    if (existingKyc) return;
    const idFront = $('idFront').files[0], idBack = $('idBack').files[0];
    validateDocument(idFront, 'Photo ID');
    if (idBack) validateDocument(idBack, 'ID back');
    const docs = [['id_front',idFront],...(idBack?[['id_back',idBack]]:[])];
    const uploaded = [];
    for (const [docType,file] of docs) {
      let cached=uploadedFiles.get(docType);
      if(!cached||cached.userId!==user.id||cached.file!==file) {
        cached={userId:user.id,file,path:user.id + '/' + crypto.randomUUID() + '-' + docType + '.' + extensionFor(file),complete:false};
        uploadedFiles.set(docType,cached);
      }
      const path=cached.path;
      if(!cached.complete) {
        const {error}=await db.storage.from('kyc-documents').upload(path,file,{cacheControl:'3600',upsert:false,contentType:file.type});
        if(error&&String(error.statusCode)!=='409'&&!/already exists|duplicate/i.test(String(error.message||'')))throw new Error('Could not securely upload ' + docType.replaceAll('_',' ') + '. Please try again.');
        cached.complete=true;
      }
      uploaded.push({doc_type:docType,path});
    }
    await window.IPFXVerification.submit(db,uploaded);
    existingKyc = true;
  }
  // International dialling codes, used to turn a nationally-formatted number (e.g. UK "07700 900123")
  // into the +E.164 form the identity check requires ("+447700900123").
  const DIAL = {GB:'44',IE:'353',US:'1',CA:'1',AU:'61',NZ:'64',ZA:'27',NG:'234',GH:'233',KE:'254',UG:'256',TZ:'255',
    EG:'20',MA:'212',DZ:'213',TN:'216',AE:'971',SA:'966',QA:'974',KW:'965',BH:'973',OM:'968',JO:'962',LB:'961',
    IL:'972',TR:'90',IN:'91',PK:'92',BD:'880',LK:'94',NP:'977',CN:'86',HK:'852',SG:'65',MY:'60',ID:'62',PH:'63',
    TH:'66',VN:'84',JP:'81',KR:'82',TW:'886',DE:'49',FR:'33',ES:'34',PT:'351',IT:'39',NL:'31',BE:'32',LU:'352',
    CH:'41',AT:'43',DK:'45',SE:'46',NO:'47',FI:'358',IS:'354',PL:'48',CZ:'420',SK:'421',HU:'36',RO:'40',BG:'359',
    GR:'30',CY:'357',MT:'356',HR:'385',SI:'386',RS:'381',UA:'380',LT:'370',LV:'371',EE:'372',BR:'55',MX:'52',
    AR:'54',CL:'56',CO:'57',PE:'51'};
  const KEEP_LEADING_ZERO = new Set(['IT']);   // Italian numbers keep their 0 after the country code
  function normalisePhone(raw, country) {
    let s = String(raw || '').trim().replace(/[^\d+]/g, '');
    if (s.startsWith('00')) s = '+' + s.slice(2);
    if (s.startsWith('+') || !s) return s;
    const code = DIAL[country];
    if (!code) return s;
    if (code === '1') return s.length === 11 && s[0] === '1' ? '+' + s : '+1' + s;
    if (!KEEP_LEADING_ZERO.has(country)) s = s.replace(/^0+/, '');
    return '+' + code + s;
  }
  // Same limits as the server's identity check, so the trader is told exactly which field to fix.
  function identityProblem() {
    const val = id => $(id).value.trim();
    const phone = normalisePhone($('phone').value, $('country').value);
    $('phone').value = phone;
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return ['phone', 'Enter your phone number with your country code, for example +44 7700 900123.'];
    if (val('firstName').length < 1 || val('firstName').length > 80) return ['firstName', 'Enter your legal first name (up to 80 characters).'];
    if (val('lastName').length < 1 || val('lastName').length > 80) return ['lastName', 'Enter your legal last name (up to 80 characters).'];
    if (val('addressLine1').length < 3) return ['addressLine1', 'Enter the first line of your address (at least 3 characters).'];
    if (val('city').length < 1) return ['city', 'Enter your town or city.'];
    if (val('postalCode').length < 2 || val('postalCode').length > 24) return ['postalCode', 'Enter a valid postcode or ZIP code.'];
    if (!/^[A-Z]{2}$/.test($('country').value)) return ['country', 'Select your country of residence.'];
    return null;
  }
  async function saveIdentity() {
    const { data:{user}, error: userError } = await db.auth.getUser();
    if (userError || !user) {
      const next = location.pathname + location.search + location.hash;
      location.href = '/login.html?next=' + encodeURIComponent(next);
      throw new Error('Sign in or create and verify your account before checkout.');
    }
    const problem = identityProblem();
    if (problem) { $(problem[0]).focus(); throw new Error(problem[1]); }
    const dob = $('dateOfBirth').value;
    const adultCutoff = new Date(); adultCutoff.setFullYear(adultCutoff.getFullYear() - 18);
    if (!dob || new Date(dob + 'T12:00:00') > adultCutoff) throw new Error('You must be at least 18 years old.');
    const profile = {
      legal_first_name: $('firstName').value.trim(), legal_last_name: $('lastName').value.trim(),
      legal_middle_names: $('middleNames').value.trim(), date_of_birth: dob, phone_e164: $('phone').value.trim(),
      address_line_1: $('addressLine1').value.trim(), address_line_2: $('addressLine2').value.trim(),
      city: $('city').value.trim(), region: $('region').value.trim(), postal_code: $('postalCode').value.trim(),
      country_code: $('country').value, nationality_code: $('nationality').value,
    };
    const { error } = await db.rpc('submit_identity_profile', { p_profile: profile });
    if (error) {
      const code = String(error.message || '');
      if (code.includes('MUST_BE_18')) throw new Error('You must be at least 18 years old.');
      if (code.includes('DATE_OF_BIRTH_INVALID')) throw new Error('Enter a valid date of birth.');
      if (code.includes('IDENTITY_RATE_LIMITED')) throw new Error('Too many attempts in the last hour. Please wait a while and try again.');
      if (code.includes('NOT_SIGNED_IN')) throw new Error('Your session has expired. Please sign in again and retry.');
      if (code.includes('IDENTITY_PROFILE_INVALID')) throw new Error('Some details are not in the expected format. Check your phone number includes your country code (e.g. +44), and that your name, address and postcode are complete.');
      throw new Error('We could not save your details right now. Please try again in a moment.');
    }
  }
  function challengeTypeForSku(sku) {
    if (sku.startsWith('fut_')) return 'futures';
    if (sku.startsWith('pac_')) return 'pac';
    if (sku.startsWith('infinity_')) return 'infinity';
    return 'traditional';
  }
  async function submitChallengeReview() {
    const sku = selectedSku();
    const details = {
      source: 'unified_challenge_application',
      experience: $('experience').value,
      referral_source: $('referral').value || null,
      employment_status: $('employmentStatus').value,
      occupation: $('occupation').value.trim(),
      source_of_funds: $('sourceOfFunds').value,
      expected_activity: $('expectedActivity').value,
      purpose: $('purpose').value,
      pep_status: $('pepStatus').value,
      id_document_type: $('idDocumentType').value,
      id_issuing_country: $('idIssuingCountry').value,
      id_expiry_date: $('idHasNoExpiry').checked ? null : $('idExpiry').value,
      id_has_no_expiry: $('idHasNoExpiry').checked,
      age_confirmed: $('ageConfirm').checked,
      terms_accepted: $('terms').checked,
      cancellation_waiver: $('cancellationWaiver').checked,
      own_behalf_confirmed: $('ownBehalf').checked,
      information_accurate: $('accuracyConfirm').checked,
      risk_disclosure_accepted: $('riskConfirm').checked,
      screening_acknowledged: $('screeningConsent').checked,
      privacy_notice_version: '2026-10-09-1.3',
      terms_version: '2026-12-09-2.11',
      held_earnings_acknowledged: challengeTypeForSku(sku) === 'infinity' ? $('heldEarningsConfirm').checked : null,
      newsletter: $('newsletter').checked,
    };
    const { data, error } = await db.rpc('submit_challenge_application', {
      p_challenge_type: challengeTypeForSku(sku),
      p_details: details,
      p_preset_id: sku,
    });
    if (error && /DOCUMENT_DATES_INVALID|NON_EXPIRING_ID_INVALID/.test(String(error.message||''))) throw new Error('Check your ID expiry date. For a national ID with no expiry date, select the no-expiry option.');
    if (error) throw new Error(String(error.message||'').includes('LEGAL_VERSION_UPDATED')?'The Terms were updated. Refresh this form and review the current Terms before submitting.':'We could not submit your challenge application. Check your details and try again.');
    return data;
  }
  function showReview(application) {
    const denied = application?.status === 'denied';
    const section = $('step2');
    section.innerHTML = `<div class="form-section" style="text-align:center;padding:48px 30px">
      <div style="width:54px;height:54px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;background:${denied?'rgba(239,68,68,.12)':'rgba(37,99,235,.12)'};color:${denied?'#ef4444':'#60a5fa'};font-size:24px">${denied?'×':'✓'}</div>
      <h2 style="margin-bottom:12px">${denied?'Approved for this challenge: No':'Application received'}</h2>
      <p style="max-width:560px;margin:0 auto;color:var(--muted);line-height:1.7">${denied
        ? (application.decision_note || 'This challenge request was not approved.')
        : 'Your identity, address and challenge details have been submitted securely. Your application is in the review queue; busy periods can take longer.'}</p>
      ${denied?'':'<p style="margin-top:14px;color:#94a3b8;font-size:.84rem">No payment has been requested and no trading account has been created.</p>'}
      <a href="/dashboard.html" class="btn-primary" style="display:inline-block;text-decoration:none;margin-top:24px">View application status</a>
    </div>`;
    document.querySelectorAll('.step').forEach((el, i) => {
      el.classList.toggle('active', i === 1);
      el.classList.toggle('completed', i < 1);
    });
    $('progressFill').style.width = '33.333%';
    window.scrollTo({top:0,behavior:'auto'});
  }
  // Free Infinity applications are approved automatically: the account is opened now and identity documents are
  // checked afterwards. Returns the new account, or null when the application has to wait for a person.
  async function openInfinityNow() {
    try {
      const result = await call({ action: 'claim_infinity', confirm_age: true }, 'trading-engine');
      return result && result.ok && result.account ? result.account : null;
    } catch (_) { return null; }   // still shown as "application received"; the dashboard retries
  }
  function showReady() {
    const section = $('step2');
    section.innerHTML = `<div class="form-section" style="text-align:center;padding:48px 30px">
      <div style="width:54px;height:54px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;background:rgba(52,211,153,.12);color:#6ee7b7;font-size:24px">✓</div>
      <h2 style="margin-bottom:12px">Congratulations, you are ready to trade</h2>
      <p style="max-width:560px;margin:0 auto;color:var(--muted);line-height:1.7">Your free $1,000 Infinity Stage 1 account is open. You can place your first trade now. We have emailed you the key rules.</p>
      <p style="max-width:560px;margin:14px auto 0;color:#94a3b8;font-size:.84rem;line-height:1.6">We check identity documents after approval. If something does not match, we may pause the account and ask for a clearer document. Identity must be verified before any payout.</p>
      <a href="/trading.html" class="btn-primary" style="display:inline-block;text-decoration:none;margin-top:24px">Start trading</a>
    </div>`;
    document.querySelectorAll('.step').forEach((el) => { el.classList.remove('active'); el.classList.add('completed'); });
    $('progressFill').style.width = '100%';
    window.scrollTo({top:0,behavior:'auto'});
  }
  function showApproved(application) {
    const section = $('step2');
    section.innerHTML = `<div class="form-section" style="text-align:center;padding:48px 30px">
      <div style="width:54px;height:54px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;background:rgba(52,211,153,.12);color:#6ee7b7;font-size:24px">✓</div>
      <h2 style="margin-bottom:12px">Approved for this challenge: Yes</h2>
      <p style="max-width:560px;margin:0 auto;color:var(--muted);line-height:1.7">Your IPFX review is complete. ${application?.challenge_type === 'infinity' ? 'Your free Infinity challenge is ready in your account.' : 'Your personalised challenge has been approved; the team will confirm the next activation step.'}</p>
      <a href="/dashboard.html" class="btn-primary" style="display:inline-block;text-decoration:none;margin-top:24px">Open your account</a>
    </div>`;
    window.scrollTo({top:0,behavior:'auto'});
  }
  async function call(body, fn) {
    const {data:{session}} = await db.auth.getSession();
    if (!session) throw new Error('Sign in or create and verify your account before checkout.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url + '/functions/v1/' + (fn || 'create-payment-intent'), {
        method:'POST', headers:{'Content-Type':'application/json', apikey:anon, Authorization:'Bearer ' + session.access_token},
        body:JSON.stringify(body), signal:controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Checkout is currently unavailable. No new payment was taken.');
      return data;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('Checkout took too long to respond. No new payment was requested; retry the same checkout.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  function resetPayment() {
    generation++;
    element?.unmount();
    element = null; elements = null; checkout = null; quote = null;
    $('step3Next').disabled = true;
    $('payForm').style.display = 'none';
    $('payDivider').style.display = 'none';
    $('payCrypto').style.display = 'none';
    $('cryptoError').style.display = 'none';
  }
  document.querySelectorAll('.tier-card').forEach(card => {
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); card.click(); }
    });
    card.addEventListener('click', () => {
      if (busy) return;
      resetPayment();
      tier = card.dataset.tier;
      document.querySelectorAll('.tier-card').forEach(c => {
        c.classList.toggle('selected', c === card);
        c.setAttribute('aria-checked', String(c === card));
      });
      $('step1Next').disabled = false;
      $('paySummaryTotal').textContent = 'Sign in to view';
    });
  });
  // When there is only one choice (the free Infinity Challenge) it is selected for the applicant, so Continue is
  // never greyed out waiting for a click on a card they have no reason to think they must press.
  const onlyChoice = document.querySelectorAll('.tier-card');
  if (onlyChoice.length === 1) onlyChoice[0].click();
  async function mountPayment() {
    if (elements || busy) return;
    if (!db || typeof window.Stripe !== 'function') {
      message('Secure checkout is temporarily unavailable. Please refresh or contact support.');
      return;
    }
    const current = ++generation;
    $('step3Next').disabled = true;
    $('payDemoNotice').style.display = 'none';
    $('payLoading').style.display = 'flex';
    try {
      const {data:{user},error} = await db.auth.getUser();
      if (error || !user?.email) throw new Error('Sign in or create and verify your account before checkout.');
      verifiedEmail = user.email;
      $('email').value = user.email; $('email').readOnly = true;
      const sku = selectedSku();
      $('payDivider').style.display = 'flex';
      $('payCrypto').style.display = 'block';
      $('payCrypto').disabled = false;
      $('payCrypto').textContent = 'Pay with Crypto (BTC, ETH, USDT & more)';
      const data = await call({action:'quote',sku});
      if (current !== generation) return;
      quote = data.product;
      stripe = window.Stripe(data.publishable_key);
      const storageKey = 'ipfx-checkout-v2:' + user.id + ':' + sku;
      let key;
      try { key = sessionStorage.getItem(storageKey); } catch {}
      if (!/^[0-9a-f-]{36}$/i.test(key || '')) key = crypto.randomUUID();
      try { sessionStorage.setItem(storageKey,key); } catch {}
      checkout = await call({sku,request_key:key,terms_version:quote.terms_version,terms_accepted:$('terms').checked});
      if (current !== generation) return;
      if (checkout.test_mode !== true) throw new Error('Unexpected checkout mode.');
      const total = new Intl.NumberFormat('en-US',{style:'currency',currency:checkout.currency}).format(checkout.amount_minor/100);
      $('paySummaryTotal').textContent = total;
      $('reviewTotal').textContent = total;
      message('Test checkout. No real money is collected and no live trading account is activated.');
      elements = stripe.elements({clientSecret:checkout.client_secret,appearance:{theme:'night',
        variables:{colorPrimary:'#2563eb',colorBackground:'#0a0a0c',colorText:'#ffffff',borderRadius:'8px'}}});
      element = elements.create('payment');
      element.mount('#payment-element');
      $('payForm').style.display = 'block';
      element.on('ready', () => { if (current === generation) $('step3Next').disabled = false; });
      element.on('loaderror', () => message('Payment form unavailable. Please retry later.'));
    } catch(error) {
      if (current === generation) message(error.message);
    } finally {
      if (current === generation) $('payLoading').style.display = 'none';
    }
  }
  $('payForm').addEventListener('submit', e => e.preventDefault());
  $('step1Next').addEventListener('click', () => step(2));
  $('step2Back').addEventListener('click', () => step(1));
  function syncIdExpiry() {
    const national=$('idDocumentType').value==='national_id';
    $('idNoExpiryOption').hidden=!national;
    if(!national)$('idHasNoExpiry').checked=false;
    const noExpiry=national&&$('idHasNoExpiry').checked;
    $('idExpiry').disabled=noExpiry;$('idExpiry').required=!noExpiry;$('idExpiryRequired').hidden=noExpiry;
    if(noExpiry)$('idExpiry').value='';
  }
  $('idDocumentType').addEventListener('change',syncIdExpiry);
  $('idHasNoExpiry').addEventListener('change',syncIdExpiry);
  syncIdExpiry();
  $('step2Next').addEventListener('click', async () => {
    if($('step2Next').disabled)return;
    $('applicationError').style.display='none';
    const fields = ['firstName','lastName','email','phone','dateOfBirth','addressLine1','city','postalCode','country','nationality','experience','employmentStatus','occupation','sourceOfFunds','expectedActivity','purpose','pepStatus','idDocumentType','idIssuingCountry'];
    for (const id of fields) {
      if (!$(id).value.trim() || !$(id).checkValidity()) { $(id).reportValidity(); $(id).focus(); return; }
    }
    const expiryError=window.IPFXVerification.expiryProblem($('idDocumentType').value,$('idHasNoExpiry').checked,$('idExpiry').value);
    if(expiryError){$('applicationError').textContent=expiryError;$('applicationError').style.display='block';$('idExpiry').focus();return;}
    const consentIds = ['ageConfirm','terms','cancellationWaiver','ownBehalf','accuracyConfirm','riskConfirm','screeningConsent'];
    if (challengeTypeForSku(selectedSku()) === 'infinity') consentIds.push('heldEarningsConfirm');
    for (const id of consentIds) {
      if (!$(id).checked) { $(id).focus(); $(id).reportValidity(); return; }
    }
    const btn = $('step2Next');
    btn.disabled = true; btn.textContent = 'Securing your details…';
    try {
      await saveIdentity();
      const {data:{user}} = await db.auth.getUser();
      await uploadVerificationDocuments(user);
      const application = await submitChallengeReview();
      if (application?.status === 'approved') {
        const type = challengeTypeForSku(selectedSku());
        if (type === 'traditional' || type === 'futures') { step(3); await mountPayment(); }
        else showApproved(application);
      } else if (application?.status === 'pending' && challengeTypeForSku(selectedSku()) === 'infinity') {
        btn.textContent = 'Opening your account…';
        if (await openInfinityNow()) showReady(); else showReview(application);
      } else {
        showReview(application);
      }
    }
    catch (error) {
      $('applicationError').textContent=error.message || 'Could not save your details.';
      $('applicationError').style.display='block';
      $('applicationError').scrollIntoView({behavior:'smooth',block:'center'});
    }
    finally { btn.disabled = false; btn.textContent = 'Continue'; }
  });
  $('step3Back').addEventListener('click', () => step(2));
  $('step3Next').addEventListener('click', async () => {
    if (!elements || !checkout) return;
    const {error} = await elements.submit();
    if (error) { message(error.message); return; }
    $('reviewTier').textContent = quote.label;
    $('reviewName').textContent = $('firstName').value + ' ' + $('lastName').value;
    $('reviewEmail').textContent = verifiedEmail;
    $('reviewCountry').textContent = $('country').selectedOptions[0].textContent;
    step(4);
  });
  $('step4Back').addEventListener('click', () => { if (!busy) step(3); });
  $('step4Submit').addEventListener('click', async () => {
    if (busy || !checkout || !elements) return;
    busy = true; $('step4Submit').disabled = true; $('step4Back').disabled = true;
    $('step4Submit').textContent = 'Confirming test payment...';
    try {
      const result = await stripe.confirmPayment({elements,redirect:'if_required',
        confirmParams:{return_url:location.origin + '/start-challenge.html'}});
      if (result.error) throw new Error(result.error.message);
      // A browser result never grants an entitlement. Wait for verified webhook state.
      let recorded = false;
      for (let i=0;i<10;i++) {
        const {order} = await call({action:'status',order_id:checkout.order_id});
        if (order.status === 'paid') { recorded = true; break; }
        if (order.status === 'review') throw new Error('Payment needs reconciliation. Do not pay again; contact support.');
        await new Promise(resolve => setTimeout(resolve,1500));
      }
      if (!recorded) throw new Error('Confirmation is still pending. Do not pay again; retain order ' + checkout.order_id + '.');
      $('confirmEmail').textContent = verifiedEmail;
      $('confirmationOrder').textContent = checkout.order_id;
      step(5);
    } catch(error) { step(3); message(error.message || 'Payment status unavailable. Do not pay again.'); }
    finally { busy=false; $('step4Submit').disabled=false; $('step4Back').disabled=false; $('step4Submit').textContent='Confirm Test Payment'; }
  });
  $('payCrypto').addEventListener('click', async () => {
    if (busy || !tier) return;
    $('cryptoError').style.display = 'none';
    busy = true; $('payCrypto').disabled = true; $('step3Next').disabled = true;
    $('payCrypto').textContent = 'Opening crypto checkout…';
    try {
      const {data:{user},error} = await db.auth.getUser();
      if (error || !user?.email) throw new Error('Sign in or create and verify your account before checkout.');
      const sku = selectedSku();
      const cryptoQuote = await call({action:'quote',sku}, 'nowpayments-checkout');
      const storageKey = 'ipfx-checkout-crypto-v1:' + user.id + ':' + sku;
      let key;
      try { key = sessionStorage.getItem(storageKey); } catch {}
      if (!/^[0-9a-f-]{36}$/i.test(key || '')) key = crypto.randomUUID();
      try { sessionStorage.setItem(storageKey,key); } catch {}
      const invoice = await call({sku,request_key:key,terms_version:cryptoQuote.product.terms_version,terms_accepted:$('terms').checked}, 'nowpayments-checkout');
      if (!invoice.invoice_url) throw new Error('Crypto checkout is unavailable right now.');
      location.href = invoice.invoice_url;
    } catch(error) {
      $('cryptoError').textContent = error.message || 'Crypto checkout is currently unavailable.';
      $('cryptoError').style.display = 'block';
      $('payCrypto').disabled = false; $('step3Next').disabled = false;
      $('payCrypto').textContent = 'Pay with Crypto (BTC, ETH, USDT & more)';
    } finally { busy = false; }
  });
  const initial = location.hash.slice(1);
  document.querySelectorAll('.tier-card').forEach(card => { if (card.dataset.tier === initial) card.click(); });
  (async () => {
    if (!db) return;
    const { data:{user} } = await db.auth.getUser();
    if (!user) return;
    $('email').value = user.email || ''; $('email').readOnly = true;
    const [{data:p},{data:k},reset] = await Promise.all([
      db.rpc('get_my_identity_profile'),
      db.from('trader_kyc').select('status').eq('user_id',user.id).in('status',['pending','verified']).maybeSingle(),
      db.rpc('get_my_infinity_reset'),
    ]);
    if (k) {
      existingKyc=true; $('kycExisting').style.display='block'; $('kycFiles').style.display='none';
      $('kycFiles').querySelectorAll('[required]').forEach(el=>el.required=false);
    }
    if(new URLSearchParams(location.search).get('type')==='infinity'&&reset.data?.reapplication_required){
      const note=document.createElement('p');note.className='form-note';note.textContent='Infinity has restarted. Please enter and submit your details again for a fresh Stage 1 application. Previous challenge progress is archived; any existing identity documents still need to be current and match your details.';
      $('step1').prepend(note);return;
    }
    if (!p?.complete) return;
    $('firstName').value=p.legal_first_name||''; $('middleNames').value=p.legal_middle_names||''; $('lastName').value=p.legal_last_name||'';
    $('phone').value=p.phone_e164||''; $('dateOfBirth').value=p.date_of_birth||'';
    $('addressLine1').value=p.address_line_1||''; $('addressLine2').value=p.address_line_2||'';
    $('city').value=p.city||''; $('region').value=p.region||''; $('postalCode').value=p.postal_code||'';
    if ([...$('country').options].some(o=>o.value===p.country_code)) $('country').value=p.country_code;
    if ([...$('nationality').options].some(o=>o.value===p.nationality_code)) $('nationality').value=p.nationality_code;
  })().catch(()=>{});
})();
