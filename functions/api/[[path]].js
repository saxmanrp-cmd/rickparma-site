// rickparma-site/functions/api/[[path]].js
// Central Payment Hub API — Cloudflare Pages Function.
// Handles Tip Rick, Song Request, Vocal Tutorial (Diamond Method), and Invoice Manager
// checkouts through one Payment Intent model backed by D1 (binding: PAYMENT_DB).
//
// Square handles cards / Apple Pay / Cash App Pay.
// PayPal handles PayPal / Venmo.
//
// SECURITY: no Square/PayPal secrets ever ship to the browser. This file only runs
// server-side. The public /pay page only ever receives env.SQUARE_APP_ID,
// env.SQUARE_LOCATION_ID and env.PAYPAL_CLIENT_ID via /api/config — none of those are secret,
// they are meant to be public (Square/PayPal's own SDKs require them client-side).
import { createBusinessCheckout, reconcileBusinessInvoice } from '../../lib/business-invoice.js';
import { notifyInvoicePayment } from '../../lib/invoice-payment-alert.js';
import { invoiceAmountCents } from '../../lib/invoice-price.js';

const ALLOWED_PUBLIC_TYPES = new Set(["tip", "song_request", "vocal_tutorial"]);
const PROXY_BASE = "https://rickparma-jsonbin-proxy.saxmanrp.workers.dev";
const INVOICE_RECEIPT_URL = "https://rickparma-booking-8582.twil.io/invoice-receipt";
const SMS_BLAST_URL = "https://sms-blast.saxmanrp.workers.dev";
const TOOLS_BASE_URL = "https://saxmanrp-cmd.github.io/rickparma-tools/invoice-creator.html";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

// Same as json(), but with an open CORS header. Used only by the small set of
// endpoints meant to be called directly from browser JS running on a different
// origin (e.g. rickparma-tools' invoice-creator.html calling /api/invoices/pay-link).
function corsJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*"
    }
  });
}

function nowIso() {
  return new Date().toISOString();
}

function safeString(value, max = 255) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

function positiveInteger(value, label = "amount") {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid ${label}.`);
  }
  return n;
}

function safeJsonParse(value, fallback) {
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

// Matches diamond-course.js's dmSha256Hex exactly — a Diamond Method account created
// by the Payment Hub must verify identically against the client-side login check.
async function dmSha256Hex(str) {
  const enc = new TextEncoder().encode(str);
  const buf = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function dmFetchStudents() {
  const res = await fetch(`${PROXY_BASE}/diamond-students`);
  const data = await res.json();
  return (data && data.record && data.record.students) || [];
}

async function dmSaveStudents(students) {
  await fetch(`${PROXY_BASE}/diamond-students`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ students })
  });
}

function squareBase(env) {
  return env.SQUARE_ENV === "production"
    ? "https://connect.squareup.com"
    : "https://connect.squareupsandbox.com";
}

function paypalBase(env) {
  return env.PAYPAL_ENV === "production"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

function serializeIntent(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    originApp: row.origin_app,
    status: row.status,
    fulfillmentStatus: row.fulfillment_status,
    amountCents: row.amount_cents,
    currency: row.currency,
    title: row.title,
    description: row.description,
    reference: row.reference,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    metadata: safeJsonParse(row.metadata_json, {}),
    createdAt: row.created_at,
    paidAt: row.paid_at,
    provider: row.provider,
    providerPaymentId: row.provider_payment_id,
    providerOrderId: row.provider_order_id
  };
}

async function getIntent(env, id) {
  const row = await env.PAYMENT_DB
    .prepare("SELECT * FROM payment_intents WHERE id = ?")
    .bind(id)
    .first();
  return serializeIntent(row);
}

async function getIntentByProviderPaymentId(env, paymentId) {
  const row = await env.PAYMENT_DB
    .prepare("SELECT * FROM payment_intents WHERE provider_payment_id = ?")
    .bind(paymentId)
    .first();
  return serializeIntent(row);
}

async function insertIntent(env, data) {
  const id = crypto.randomUUID();
  const createdAt = nowIso();

  await env.PAYMENT_DB.prepare(`
    INSERT INTO payment_intents (
      id, type, status, amount_cents, currency,
      title, description, reference,
      customer_name, customer_email, customer_phone,
      metadata_json, created_at, updated_at, origin_app, fulfillment_status
    ) VALUES (?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
  `).bind(
    id,
    data.type,
    data.amountCents,
    data.currency || "USD",
    data.title,
    data.description || null,
    data.reference || null,
    data.customerName || null,
    data.customerEmail || null,
    data.customerPhone || null,
    JSON.stringify(data.metadata || {}),
    createdAt,
    createdAt,
    data.originApp || data.type || null
  ).run();

  return getIntent(env, id);
}

async function insertEvent(env, { intentId, eventType, provider = null, providerId = null, amountCents = null, payload = {} }) {
  await env.PAYMENT_DB.prepare(`
    INSERT INTO payment_events (
      id, intent_id, event_type, provider, provider_id, amount_cents, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    crypto.randomUUID(), intentId, eventType, provider, providerId, amountCents, JSON.stringify(payload), nowIso()
  ).run();
}

// Idempotent webhook-event claim: returns true if this is the first time we've
// seen this provider+eventId (and records it), false if it's a duplicate delivery.
async function claimWebhookEvent(env, { id, provider, eventType, intentId, payload }) {
  const result = await env.PAYMENT_DB.prepare(`
    INSERT OR IGNORE INTO webhook_events (id, provider, event_type, intent_id, payload_json, received_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(id, provider, eventType, intentId || null, JSON.stringify(payload || {}), nowIso()).run();

  return Boolean(result.meta && result.meta.changes > 0);
}

async function markIntentPaid(env, { intentId, provider, paymentId = null, orderId = null }) {
  const existing = await getIntent(env, intentId);
  if (!existing) throw new Error("Payment intent not found.");
  if (existing.status === "PAID") {
    if (existing.fulfillmentStatus === "ERROR") await runFulfillment(env, existing);
    return existing;
  }

  const paidAt = nowIso();
  await env.PAYMENT_DB.prepare(`
    UPDATE payment_intents
    SET status = 'PAID', provider = ?, provider_payment_id = ?, provider_order_id = ?, paid_at = ?, updated_at = ?
    WHERE id = ?
  `).bind(provider, paymentId, orderId, paidAt, paidAt, intentId).run();

  const paid = await getIntent(env, intentId);
  await runFulfillment(env, paid).catch((err) => {
    console.error("Fulfillment error", intentId, err);
  });
  return paid;
}

// --- Fulfillment dispatch -----------------------------------------------
// Runs automatically once an intent is confirmed PAID (from either the
// synchronous provider response or a verified webhook). Marks its own
// completion on payment_intents.fulfillment_status so it's safe to re-run.

async function markFulfillment(env, intentId, status) {
  await env.PAYMENT_DB.prepare(
    `UPDATE payment_intents SET fulfillment_status = ?, updated_at = ? WHERE id = ?`
  ).bind(status, nowIso(), intentId).run();
}

// Match Invoice Creator's total: event prices plus additional charges.
// Legacy invoices without events store their amounts in lineItems alone.
export function invoiceBalanceCents(invoice) {
  const cents = (items) => (items || []).reduce((sum, item) => sum + Math.round((Number(item.amount) || 0) * 100), 0);
  return invoiceAmountCents(invoice) - cents(invoice.payments);
}

// Records a completed Payment Hub charge back onto the matching invoice in the
// Invoice Manager's KV store, so Rick sees it in Invoice Creator without any
// manual re-entry. NOTE: the KV proxy wraps reads in {record:{invoices:[...]}}
// (jsonbin.io-compatibility shape) and only accepts GET/PUT — invoice-creator.html
// itself reads/writes the exact same way, so this mirrors that contract exactly.
export async function fulfillInvoice(env, intent, { sendNotifications = true } = {}) {
  if (!intent.reference) return "SKIPPED_NO_REFERENCE";
  const res = await fetch(`${PROXY_BASE}/invoices`);
  if (!res.ok) throw new Error(`Invoice storage read failed: ${res.status}`);
  const data = await res.json();
  const invoices = (data && data.record && data.record.invoices) || [];
  const idx = invoices.findIndex((inv) => inv.id === intent.reference);
  if (idx === -1) return "SKIPPED_NOT_FOUND";

  const invoice = invoices[idx];
  if (intent.originApp === 'invoice_manager' && invoice.profileId === 'parma-entertainment-group-llc')
    throw new Error('Invoice belongs to a different payment profile.');
  invoice.payments = invoice.payments || [];
  const transactionId = intent.providerPaymentId || intent.providerOrderId || intent.id;
  const existing = invoice.payments.find(payment => payment.source === 'payment_hub' &&
    (payment.paymentIntentId === intent.id || payment.transactionId === transactionId));
  const newPayment = !existing;
  if (newPayment) {
    invoice.payments.push({
      date: nowIso().slice(0, 10),
      amount: intent.amountCents / 100,
      method: intent.provider === "square" ? "Card" : intent.provider === "paypal" ? "PayPal" : (intent.provider || "Card"),
      source: "payment_hub",
      transactionId,
      paymentIntentId: intent.id
    });
    invoices[idx] = invoice;
    const saved = await fetch(`${PROXY_BASE}/invoices`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invoices })
    });
    if (!saved.ok) throw new Error(`Invoice storage write failed: ${saved.status}`);
  }

  if (!sendNotifications) return 'RECONCILED';

  // If this payment brings the invoice to a zero balance, text the client a
  // paid-in-full receipt at the phone number already on file for the invoice.
  const balanceCents = invoiceBalanceCents(invoice);
  if (newPayment && balanceCents <= 0 && invoice.clientPhone) {
    const total = invoiceAmountCents(invoice) / 100;
    try {
      const params = new URLSearchParams();
      params.append("to", invoice.clientPhone);
      params.append("name", invoice.clientName || "there");
      params.append("invoiceNumber", invoice.invoiceNumber || invoice.id || "");
      params.append("total", total.toFixed(2));
      await fetch(INVOICE_RECEIPT_URL, { method: "POST", body: params });
    } catch (err) {
      console.error("invoice receipt SMS error", intent.id, err);
    }
  }
  try {
    await notifyInvoicePayment(env, { invoice, source:'personal', paymentId:transactionId,
      amountCents:intent.amountCents, balanceCents, newPayment });
  } catch (err) {
    console.error('Invoice payment SMS error', intent.id, err);
    return 'ERROR'; // The ledger is already saved; a fulfillment retry sends only the pending text.
  }
  return "FULFILLED";
}

// Repair a personal invoice from paid Square/PayPal intents when a later edit
// or another device has overwritten the shared invoice document. Pending and
// failed checkouts are never copied into the invoice ledger.
export async function reconcilePersonalInvoice(env, invoiceId) {
  if (!env.PAYMENT_DB) throw new Error('Payment status is unavailable.');
  const response = await fetch(`${PROXY_BASE}/invoices?t=${Date.now()}`, { cache:'no-store' });
  if (!response.ok) throw new Error('Invoice storage is unavailable.');
  const invoices = (await response.json()).record?.invoices;
  const invoice = Array.isArray(invoices) && invoices.find(item => item.id === invoiceId);
  if (!invoice || invoice.profileId === 'parma-entertainment-group-llc') {
    const error = new Error('Personal invoice not found.'); error.status = 404; throw error;
  }
  const rows = await env.PAYMENT_DB.prepare(`
    SELECT * FROM payment_intents
    WHERE origin_app='invoice_manager' AND type='invoice' AND reference=?
      AND status='PAID' AND currency='USD' AND amount_cents>0
      AND provider IN ('square','paypal') AND provider_payment_id IS NOT NULL
    ORDER BY paid_at ASC
  `).bind(invoiceId).all();
  for (const row of rows.results || []) {
    if (!Number.isSafeInteger(row.amount_cents) || !row.provider_payment_id || !row.id) continue;
    await fulfillInvoice(env, serializeIntent(row), { sendNotifications:false });
  }
  const latest = await fetch(`${PROXY_BASE}/invoices?t=${Date.now()}`, { cache:'no-store' });
  if (!latest.ok) throw new Error('Invoice storage is unavailable.');
  const saved = (await latest.json()).record?.invoices?.find(item => item.id === invoiceId);
  if (!saved || saved.profileId === 'parma-entertainment-group-llc') throw new Error('Personal invoice not found.');
  return { invoice:saved };
}

// Fires the same SMS alert the Song Request app used to send on submit — but
// now only once the Payment Hub has confirmed the payment actually completed
// (Square/PayPal synchronous response or verified webhook), instead of trusting
// the browser to report a successful payment.
async function songRequestSmsEnabled() {
  try {
    const res = await fetch(`${PROXY_BASE}/songs`);
    const data = await res.json();
    return (data && data.record && data.record.smsRequestsEnabled) !== false;
  } catch (err) {
    return true;
  }
}

// Appends one entry to the Requests tab log in Song Manager. Runs regardless of
// the smsRequestsEnabled toggle — muting texts should not stop Rick from seeing
// the request land in the app.
async function logSongRequestEntry(entry) {
  const res = await fetch(`${PROXY_BASE}/song-requests-log`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Request log read failed: ${res.status}`);
  const data = await res.json();
  const log = (data && data.record) || { requests: [] };
  log.requests = log.requests || [];
  if (!log.requests.some(request => request.id === entry.id)) log.requests.push(entry);
  if (log.requests.length > 200) log.requests = log.requests.slice(-200);
  const saved = await fetch(`${PROXY_BASE}/song-requests-log`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(log)
  });
  if (!saved.ok) throw new Error(`Request log write failed: ${saved.status}`);
}

async function sendOwnerText(env, message) {
  if (!env.SMS_BLAST_ADMIN_TOKEN || !env.TIP_NOTIFICATION_PHONE) throw new Error('Text alerts are not configured');
  const digits = String(env.TIP_NOTIFICATION_PHONE).replace(/\D/g, '');
  const phone = digits.length === 10 ? `+1${digits}` : `+${digits}`;
  const response = await fetch(`${SMS_BLAST_URL}/api/conversations/reply`, {
    method: 'POST',
    headers: { 'content-type':'application/json', 'X-Admin-Token':env.SMS_BLAST_ADMIN_TOKEN },
    body: JSON.stringify({ phone, message })
  });
  if (!response.ok) throw new Error(`Text alert failed with ${response.status}`);
}

function paidSongMessage(intent) {
  const song = intent.metadata?.song || intent.description || 'Song request';
  const parts = song.split(/\s+\+\s+BOGO:\s+/i);
  return [parts.length > 1 ? 'BOGO' : 'PAID', ...parts, intent.customerName ? `Name: ${intent.customerName}` : '']
    .filter(Boolean).join('\n');
}

export async function fulfillSongRequest(env, intent) {
  try {
    const meta = intent.metadata || {};
    const songLabel = meta.song || intent.description || "Song request";
    const isDj = meta.requestType === 'dj';
    await logSongRequestEntry({
      id: "r" + intent.id,
      name: intent.customerName || "Someone",
      song: isDj ? meta.djSong : songLabel,
      artist: isDj ? meta.djArtist : "",
      requestType: isDj ? 'dj' : 'performance',
      requestLink: isDj ? meta.requestLink || '' : '',
      outcome: "PAID",
      ts: Date.now()
    });
    const smsOn = await songRequestSmsEnabled();
    if (!smsOn) return "FULFILLED";
    if (isDj) {
      const message = [
        'DJ request',
        `Artist: ${meta.djArtist}`,
        `Song: ${meta.djSong}`,
        meta.requestLink || ''
      ].filter(Boolean).join('\n');
      await sendOwnerText(env, message);
      return "FULFILLED";
    }
    await sendOwnerText(env, paidSongMessage(intent));
    return "FULFILLED";
  } catch (err) {
    console.error("fulfillSongRequest error", intent.id, err);
    return "ERROR";
  }
}

// Sends Rick an SMS only after a tip payment is confirmed PAID.
export async function fulfillTip(env, intent, rethrow = false) {
  try {
    const dollars = (Number(intent.amountCents || 0) / 100).toFixed(2);
    const amount = `$${dollars.endsWith(".00") ? dollars.slice(0, -3) : dollars}`;
    await sendOwnerText(env, ['TIP', intent.customerName || '', amount].filter(Boolean).join('\n'));
    return "FULFILLED";
  } catch (err) {
    console.error("fulfillTip error", intent.id, err);
    if (rethrow) throw err;
    return "ERROR";
  }
}

export async function sendFreeSongAlert(request, env) {
  const body = await request.json();
  const token = safeString(body.token, 100);
  const songId = safeString(body.songId, 100);
  const name = safeString(body.name, 100);
  if (!token || !songId) return json({ error:'Free spin details are missing.' }, 400);

  const settingsResponse = await fetch(`${PROXY_BASE}/songs`, { cache:'no-store' });
  if (!settingsResponse.ok) return json({ error:'Song requests are temporarily unavailable.' }, 503);
  const settings = (await settingsResponse.json()).record || {};
  if (settings.songRequestLive === false || settings.performanceModeEnabled === false) {
    return json({ error:'Performance requests are closed.' }, 409);
  }
  const song = (settings.songs || []).find(item => item.id === songId);
  if (!song) return json({ error:'Song not found.' }, 404);

  const claimedAt = nowIso();
  const cutoff = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
  const claim = await env.PAYMENT_DB.prepare(`
    UPDATE song_free_spin_claims SET claimed_at = ?
    WHERE token = ? AND song_id = ? AND claimed_at IS NULL AND created_at >= ?
    RETURNING song_id
  `).bind(claimedAt, token, songId, cutoff).first();
  if (!claim) return json({ error:'This free spin has already been used or has expired.' }, 409);

  if (settings.smsRequestsEnabled !== false) {
    try {
      await sendOwnerText(env, ['FREE', `${song.t}${song.a ? ` - ${song.a}` : ''}`, name ? `Name: ${name}` : ''].filter(Boolean).join('\n'));
    } catch (error) {
      await env.PAYMENT_DB.prepare('UPDATE song_free_spin_claims SET claimed_at = NULL WHERE token = ? AND claimed_at = ?')
        .bind(token, claimedAt).run();
      throw error;
    }
  }
  return json({ ok:true });
}

async function retryFulfillment(request, env) {
  if (!requireBearer(request, env.FULFILLMENT_RETRY_TOKEN)) {
    return json({ error: "Unauthorized." }, 401);
  }

  const body = await request.json();
  const intent = await getIntent(env, safeString(body.intentId, 100));
  if (!intent || intent.status !== "PAID" || intent.fulfillmentStatus !== "ERROR") {
    return json({ error: "No failed paid fulfillment found." }, 409);
  }

  await fulfillTip(env, intent, true);
  await insertEvent(env, {
    intentId: intent.id,
    eventType: "FULFILLMENT_FULFILLED",
    provider: intent.provider,
    amountCents: intent.amountCents,
    payload: { type: intent.type, source: "secure_retry" }
  });
  await markFulfillment(env, intent.id, "FULFILLED");
  const updated = await getIntent(env, intent.id);
  return json({ ok: updated.fulfillmentStatus === "FULFILLED", fulfillmentStatus: updated.fulfillmentStatus });
}

// Creates the Diamond Method student account only once payment is confirmed —
// mirrors fulfillSongRequest's "never trust the browser" pattern. The password
// itself was never stored anywhere; only its salted SHA-256 hash (computed at
// intent-creation time) travels through payment_intents.metadata_json.
async function fulfillVocalTutorial(env, intent) {
  try {
    const email = (intent.customerEmail || "").trim().toLowerCase();
    const salt = intent.metadata && intent.metadata.dmSalt;
    const passwordHash = intent.metadata && intent.metadata.dmPasswordHash;

    if (!email || !salt || !passwordHash) {
      console.error("fulfillVocalTutorial missing account data", intent.id);
      return "ERROR";
    }

    const students = await dmFetchStudents();

    if (students.some((s) => (s.email || "").toLowerCase() === email)) {
      // Already enrolled (e.g. fulfillment re-run via webhook after sync
      // response already created the account) — idempotent no-op.
      return "FULFILLED";
    }

    students.push({
      email,
      salt,
      passwordHash,
      unlockedUpTo: 1,
      enrolledAt: nowIso(),
      source: "payment_hub"
    });

    await dmSaveStudents(students);
    return "FULFILLED";
  } catch (err) {
    console.error("fulfillVocalTutorial error", intent.id, err);
    return "ERROR";
  }
}

async function runFulfillment(env, intent) {
  let outcome = "NOOP";
  try {
    if (intent.type === "invoice") {
      outcome = await fulfillInvoice(env, intent);
    } else if (intent.type === "tip") {
      outcome = await fulfillTip(env, intent);
    } else if (intent.type === "song_request") {
      outcome = await fulfillSongRequest(env, intent);
    } else if (intent.type === "vocal_tutorial") {
      outcome = await fulfillVocalTutorial(env, intent);
    }
  } catch (err) {
    console.error("runFulfillment error", intent.id, err);
    outcome = "ERROR";
  }

  await insertEvent(env, {
    intentId: intent.id,
    eventType: "FULFILLMENT_" + outcome,
    provider: intent.provider,
    amountCents: intent.amountCents,
    payload: { type: intent.type }
  });

  if (outcome === "FULFILLED") await markFulfillment(env, intent.id, "FULFILLED");
  else if (outcome === "ERROR") await markFulfillment(env, intent.id, "ERROR");
  else await markFulfillment(env, intent.id, "PENDING");
}

// --- Public + trusted-integration intent creation ------------------------

export async function createPublicIntent(request, env) {
  const body = await request.json();
  const type = safeString(body.type, 40);

  if (!ALLOWED_PUBLIC_TYPES.has(type)) {
    return json({ error: "Unsupported checkout type." }, 400);
  }

  let amountCents;
  let title;
  let description = safeString(body.note, 120);
  const metadata = {};

  if (type === "tip") {
    amountCents = positiveInteger(body.amountCents);
    const min = Number(env.TIP_MIN_CENTS || 100);
    if (amountCents < min) return json({ error: `Minimum tip is $${(min / 100).toFixed(2)}.` }, 400);
    title = "Tip Rick Parma";
  }

  if (type === "song_request") {
    // The master switch and the selected request mode both apply at checkout.
    // This also prevents an old payment link from bypassing a closed mode.
    let availability;
    try {
      const settings = await fetch(`${PROXY_BASE}/songs`, { cache:'no-store' });
      if (!settings.ok) throw new Error('Song settings unavailable');
      availability = (await settings.json()).record || {};
    } catch (_) { return json({ error:'Song requests are temporarily unavailable. Please try again.' }, 503); }
    if (availability.songRequestLive === false ||
        (body.djRequest === true ? availability.djModeEnabled !== true : availability.performanceModeEnabled === false)) {
      return json({ error:'This song request mode is closed right now.' }, 409);
    }
    amountCents = positiveInteger(body.amountCents);
    const configuredPrice = body.djRequest === true
      ? availability.prices?.dj ?? availability.prices?.general ?? 5
      : availability.prices?.general ?? 5;
    const configuredMin = Math.round(Number(configuredPrice) * 100);
    const min = Math.max(Number(env.SONG_REQUEST_MIN_CENTS || 500), Number.isSafeInteger(configuredMin) ? configuredMin : 500);
    if (amountCents < min) return json({ error: `Minimum song request is $${(min / 100).toFixed(2)}.` }, 400);
    const song = safeString(body.song, 250);
    if (!song) return json({ error: "Song request is required." }, 400);
    title = "Song Request";
    description = song;
    metadata.song = song;
    metadata.note = safeString(body.note, 120);
    // Count only verified paid performance requests for the same phone and gig.
    const spinDeviceId = String(body.spinDeviceId || '').trim();
    if (body.djRequest !== true && /^[0-9a-f-]{36}$/i.test(spinDeviceId)) {
      metadata.spinDeviceId = spinDeviceId;
      metadata.spinCycleId = String(availability.spinCycleId || 'legacy').slice(0, 100);
    }
    if (body.djRequest === true) {
      const djSong = safeString(body.djSong, 80);
      const djArtist = safeString(body.djArtist, 80);
      if (!djSong || !djArtist) return json({ error: "DJ requests need a song and artist." }, 400);
      const requestLink = safeString(body.requestLink, 500);
      if (requestLink) {
        try { if (!['https:', 'http:'].includes(new URL(requestLink).protocol)) throw new Error('Invalid link'); }
        catch (_) { return json({ error: 'Invalid shared song link.' }, 400); }
      }
      metadata.requestType = 'dj';
      metadata.djSong = djSong;
      metadata.djArtist = djArtist;
      metadata.requestLink = requestLink || '';
    }
    if (body.songRequestId) metadata.songRequestId = safeString(body.songRequestId, 100);
  }

  if (type === "vocal_tutorial") {
    amountCents = positiveInteger(Number(env.VOCAL_TUTORIAL_PRICE_CENTS || 2000), "tutorial price");
    title = "Diamond Method Vocal Tutorial";
    description = "Rick Parma — Diamond Method course enrollment";
    metadata.product = "diamond_method";

    const email = safeString(body.customerEmail, 200);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ error: "A valid email is required to enroll." }, 400);
    }
    const password = safeString(body.password, 200);
    if (!password || password.length < 6) {
      return json({ error: "Password must be at least 6 characters." }, 400);
    }

    try {
      const students = await dmFetchStudents();
      if (students.some((s) => (s.email || "").toLowerCase() === email.toLowerCase())) {
        return json({ error: "That email is already enrolled. Please log in instead." }, 409);
      }
    } catch (err) {
      console.error("diamond roster lookup failed", err);
    }

    // Hash immediately — the plaintext password only ever exists in memory
    // for this one request and is never written to D1 or anywhere else.
    const salt = crypto.randomUUID();
    metadata.dmSalt = salt;
    metadata.dmPasswordHash = await dmSha256Hex(salt + password);
  }

  const intent = await insertIntent(env, {
    type,
    originApp: type,
    amountCents,
    title,
    description,
    customerName: safeString(body.customerName, 100),
    customerEmail: safeString(body.customerEmail, 200),
    customerPhone: safeString(body.customerPhone, 40),
    metadata
  });

  await insertEvent(env, { intentId: intent.id, eventType: "INTENT_CREATED", amountCents: intent.amountCents, payload: { source: "public_checkout" } });
  return json({ intent }, 201);
}

function requireBearer(request, expected) {
  const auth = request.headers.get("authorization") || "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return Boolean(expected && supplied && supplied === expected);
}

// Server-to-server only. Used by future trusted apps that already know an exact,
// browser-uncontrollable amount and hold the shared INTEGRATION_API_KEY.
async function createIntegrationIntent(request, env) {
  if (!requireBearer(request, env.INTEGRATION_API_KEY)) {
    return json({ error: "Unauthorized." }, 401);
  }

  const body = await request.json();
  const amountCents = positiveInteger(body.amountCents);
  const type = safeString(body.type, 40) || "invoice";

  const intent = await insertIntent(env, {
    type,
    originApp: safeString(body.originApp, 40) || type,
    amountCents,
    currency: safeString(body.currency, 3) || "USD",
    title: safeString(body.title, 120) || "Payment",
    description: safeString(body.description, 500),
    reference: safeString(body.reference, 127),
    customerName: safeString(body.customerName, 100),
    customerEmail: safeString(body.customerEmail, 200),
    customerPhone: safeString(body.customerPhone, 40),
    metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {}
  });

  await insertEvent(env, { intentId: intent.id, eventType: "INTENT_CREATED", amountCents: intent.amountCents, payload: { source: "trusted_integration" } });

  const base = String(env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
  return json({ intent, checkoutUrl: `${base}/pay/?intent=${encodeURIComponent(intent.id)}` }, 201);
}
// Booking-inquiry sync: the homepage's Booking form used to POST straight to
// a Twilio Function (rickparma-booking-8582.twil.io/invoice-sync) that wrote
// to the old jsonbin.io API. That key is dead (403s on every write now), and
// jsonbin.io isn't even what invoice-creator.html reads from anymore, so
// inquiries never showed up as drafts there. This does the same job against
// the real KV-backed store (PROXY_BASE) using the exact same GET/PUT contract
// invoice-creator.html itself uses: GET returns { record: { invoices } },
// PUT takes { invoices }.
async function syncBookingInvoice(request, env) {
    const body = await request.json().catch(() => ({}));
    const invoice = body && typeof body.invoice === "object" ? body.invoice : null;
    if (!invoice) return corsJson({ error: "Missing invoice payload." }, 400);
    // Public booking requests must contain an actual person and a way to reply.
    // A direct POST can bypass the browser's required name field.
    const name = (safeString(invoice.clientName, 120) || '');
    const email = (safeString(invoice.clientEmail, 200) || '');
    const phone = (safeString(invoice.clientPhone, 40) || '');
    if (name.length < 2 || (!email && !phone)) {
      return corsJson({ error: "Please enter your name and email or phone number." }, 400);
    }
    invoice.clientName = name;
    invoice.clientEmail = email;
    invoice.clientPhone = phone;
    if (!invoice.id) invoice.id = "inv_" + Date.now();
    invoice.lineItems = Array.isArray(invoice.lineItems) ? invoice.lineItems : [];
    invoice.payments = Array.isArray(invoice.payments) ? invoice.payments : [];

    const res = await fetch(`${PROXY_BASE}/invoices`);
    const data = await res.json();
    const invoices = (data && data.record && data.record.invoices) || [];
    invoices.push(invoice);

    const saved = await fetch(`${PROXY_BASE}/invoices`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ invoices })
    });
    if (!saved.ok) return corsJson({ error: "Could not save the booking inquiry." }, 502);

    // Send the alert from the saved inquiry, so the text reflects all form fields
    // and a failed save cannot produce a misleading booking notification.
    const fields = [
      ["Name", invoice.clientName], ["Email", invoice.clientEmail],
      ["Phone", invoice.clientPhone], ["Event", invoice.eventName],
      ["Venue", invoice.venueName], ["Street address", invoice.addrStreet],
      ["Unit / suite", invoice.addrUnit], ["City", invoice.addrCity],
      ["State", invoice.addrState], ["Zip", invoice.addrZip],
      ["Performance", invoice.perfType], ["Date", invoice.eventDate],
      ["Start time", invoice.timeStart], ["End time", invoice.timeEnd],
      ["Event type", invoice.eventType], ["Venue type", invoice.venueType],
      ["Guests", invoice.guests],
    ];
    // bookingNotes contains the remaining selections: sound, multiple areas,
    // concessions, and referral source.
    const details = String(invoice.bookingNotes || '').split(' | ');
    const message = ['New website booking', ...fields
      .filter(([, value]) => String(value || '').trim())
      .map(([label, value]) => `${label}: ${String(value).trim()}`),
      ...details.filter(Boolean)].join('\n');
    if (env.SMS_BLAST_ADMIN_TOKEN && env.TIP_NOTIFICATION_PHONE) {
      try {
        const sms = await fetch(`${SMS_BLAST_URL}/api/conversations/reply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'X-Admin-Token': env.SMS_BLAST_ADMIN_TOKEN },
          body: JSON.stringify({ phone: env.TIP_NOTIFICATION_PHONE, message })
        });
        if (!sms.ok) console.error('Booking alert failed', sms.status);
      } catch (error) {
        console.error('Booking alert failed', error);
      }
    } else {
      console.error('Booking alert credentials are not configured');
    }

    return corsJson({ ok: true, id: invoice.id });
}


// Called directly from invoice-creator.html's browser JS (a different origin),
// so it's public + CORS-open — but safe, because the amount charged is looked
// up and clamped against the REAL invoice balance server-side, never trusted
// blindly from the client. This is what "Wire Invoice Manager to Payment Hub"
// wires up: it lets a client pay a real invoice by Card/Apple Pay/PayPal through
// Square/PayPal (verified, webhook-confirmed) instead of only the honor-system
// Zelle/Venmo/CashApp deep links Invoice Creator already has.
async function createInvoicePayLink(request, env, requiredProfile = null) {
  const body = await request.json().catch(() => ({}));
  const invoiceId = safeString(body.invoiceId, 100);
  if (!invoiceId) return corsJson({ error: "Missing invoiceId." }, 400);

  let amountCents;
  try {
    amountCents = positiveInteger(body.amountCents);
  } catch (err) {
    return corsJson({ error: err.message }, 400);
  }

  const res = await fetch(`${PROXY_BASE}/invoices`);
  const data = await res.json();
  const invoices = (data && data.record && data.record.invoices) || [];
  const invoice = invoices.find((inv) => inv.id === invoiceId);
  if (!invoice) return corsJson({ error: "Invoice not found." }, 404);
  if (invoice.priceOption?.onlinePriceEnabled && invoice.priceOption.cashDiscountApplied)
    return corsJson({ error: "The cash/bank price is arranged directly with the invoice issuer." }, 409);

  const businessProfile = "parma-entertainment-group-llc";
  const issuerProfileId = invoice.profileId === businessProfile ? businessProfile : "rick-parma";
  if (requiredProfile && issuerProfileId !== requiredProfile) return corsJson({ error: "Invoice belongs to a different payment profile." }, 400);
  if (body.profileId && body.profileId !== issuerProfileId) return corsJson({ error: "Invoice profile does not match." }, 400);

  if (issuerProfileId === businessProfile) {
    try {
      return corsJson(await createBusinessCheckout(env, invoiceId, amountCents), 201);
    } catch (error) {
      return corsJson({ error: error.message || 'Business checkout is unavailable.' }, error.status || 503);
    }
  }

  const balanceCents = invoiceBalanceCents(invoice);

  if (balanceCents <= 0) return corsJson({ error: "This invoice is already paid in full." }, 409);
  if (amountCents > balanceCents) amountCents = balanceCents;

  const intent = await insertIntent(env, {
    type: "invoice",
    originApp: "invoice_manager",
    amountCents,
    title: `Invoice payment — ${invoice.clientName || "Client"}`,
    description: invoice.eventName ? `Event: ${invoice.eventName}` : null,
    reference: invoice.id,
    customerName: invoice.clientName,
    customerEmail: invoice.clientEmail,
    customerPhone: invoice.clientPhone,
    metadata: { invoiceNumber: invoice.invoiceNumber }
  });

  await insertEvent(env, { intentId: intent.id, eventType: "INTENT_CREATED", amountCents: intent.amountCents, payload: { source: "invoice_pay_link" } });

  const base = String(env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
  return corsJson({ intent, checkoutUrl: `${base}/pay/?intent=${encodeURIComponent(intent.id)}` }, 201);
}

  // Builds the same message text Invoice Creator has always used for each share kind,
// plus a link back to the client-facing invoice-creator.html view for that invoice.
function buildInvoiceShareText(kind, invoice) {
    const profileId = invoice.profileId === "parma-entertainment-group-llc" ? invoice.profileId : "rick-parma";
    const issuer = profileId === "rick-parma" ? "Rick Parma" : "Parma Entertainment Group LLC";
    const link = `${TOOLS_BASE_URL}?${kind}=${encodeURIComponent(invoice.id)}&profile=${encodeURIComponent(profileId)}`;
    if (kind === "sign") return `Please review and sign your invoice from ${issuer}: ${link}`;
    if (kind === "receipt") return `Here is your invoice receipt from ${issuer}: ${link}`;
    return `Tap to make a payment on your invoice from ${issuer}: ${link}`;
}

// Called directly from invoice-creator.html's Send Payment Link / Send Receipt /
// Share for Signature buttons. Looks up the client's real phone number server-side
// (never trusts a client-supplied number) and sends the text through the sms-blast
// Worker's own /api/conversations/reply endpoint, using a server-held admin token —
// so the message goes out from the Twilio toll-free number and shows up in the
// Messages tab of rickparma-tools/admin.html, instead of opening Rick's own
// Messages app under his personal number.
async function sendInvoiceText(request, env) {
    const body = await request.json().catch(() => ({}));
    const invoiceId = safeString(body.invoiceId, 100);
    const kind = safeString(body.kind, 20);
    if (!invoiceId) return corsJson({ error: "Missing invoiceId." }, 400);
    if (!["pay", "receipt", "sign"].includes(kind)) return corsJson({ error: "Invalid kind." }, 400);

    const res = await fetch(`${PROXY_BASE}/invoices`);
    const data = await res.json();
    const invoices = (data && data.record && data.record.invoices) || [];
    const invoice = invoices.find((inv) => inv.id === invoiceId);
    if (!invoice) return corsJson({ error: "Invoice not found." }, 404);
    const profileId = invoice.profileId === "parma-entertainment-group-llc" ? invoice.profileId : "rick-parma";
    if (body.profileId && body.profileId !== profileId) return corsJson({ error: "Invoice profile does not match." }, 400);

    const phone = safeString(invoice.clientPhone, 40);
    if (!phone) return corsJson({ error: "This invoice has no client phone number on file." }, 400);

    if (!env.SMS_BLAST_ADMIN_TOKEN) {
          console.error("SMS_BLAST_ADMIN_TOKEN not configured");
          return corsJson({ error: "Text sending is not configured yet." }, 500);
    }

    const message = buildInvoiceShareText(kind, invoice);

    const smsRes = await fetch(`${SMS_BLAST_URL}/api/conversations/reply`, {
          method: "POST",
          headers: {
                  "content-type": "application/json",
                  "X-Admin-Token": env.SMS_BLAST_ADMIN_TOKEN
          },
          body: JSON.stringify({ phone, message })
    });

    const smsData = await smsRes.json().catch(() => ({}));
    if (!smsRes.ok) {
          console.error("sms-blast send error", smsData);
          return corsJson({ error: smsData?.error || "Failed to send text." }, smsRes.status);
    }

    return corsJson({ ok: true, phone, message });
}

// The client signs through this endpoint so the notification follows a saved
// signature, rather than relying on an untrusted browser-side SMS request.
export async function signInvoice(request, env, fetcher = fetch) {
  const body = await request.json().catch(() => ({}));
  const invoiceId = safeString(body.invoiceId, 100);
  const profileId = safeString(body.profileId, 80) || 'rick-parma';
  const dateId = safeString(body.dateId, 100);
  const name = safeString(body.name, 100);
  const date = safeString(body.date, 10);
  const image = body.signature;
  if (!invoiceId || !name || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') ||
      typeof image !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > 250000) {
    return corsJson({ error: 'Valid signature, name, and date are required.' }, 400);
  }

  const response = await fetcher(`${PROXY_BASE}/invoices`);
  if (!response.ok) return corsJson({ error: 'Could not load invoice.' }, 503);
  const data = await response.json();
  const invoices = (data?.record?.invoices || []);
  const invoice = invoices.find(inv => inv.id === invoiceId &&
    (inv.profileId === 'parma-entertainment-group-llc' ? inv.profileId : 'rick-parma') === profileId);
  if (!invoice) return corsJson({ error: 'Invoice not found.' }, 404);

  let slot = invoice;
  let eventDate = null;
  if (dateId) {
    const event = (invoice.events || []).find(item => item.dateId === dateId);
    if (!event) return corsJson({ error: 'Invoice date not found.' }, 404);
    invoice.dateSignatures ||= {};
    slot = invoice.dateSignatures[dateId] ||= {};
    eventDate = event.eventDate;
  }
  if (slot.clientSignatureImg) return corsJson({ ok: true, alreadySigned: true, invoice });

  Object.assign(slot, { clientSignatureImg: image, clientSignDate: date, clientSignedName: name });
  const saved = await fetcher(`${PROXY_BASE}/invoices`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invoices })
  });
  if (!saved.ok) return corsJson({ error: 'Could not save signature.' }, 503);

  // A unique claim prevents double taps and repeated requests from texting twice.
  // The table is created lazily, like the site's song spin state table.
  try {
    if (!env.SMS_BLAST_ADMIN_TOKEN || !env.TIP_NOTIFICATION_PHONE) throw new Error('Signature SMS is not configured');
    await env.PAYMENT_DB.prepare(`CREATE TABLE IF NOT EXISTS invoice_signature_alerts (
      signature_key TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL
    )`).run();
    const key = `${invoiceId}:${dateId || 'whole'}`;
    const claim = await env.PAYMENT_DB.prepare(
      "INSERT OR IGNORE INTO invoice_signature_alerts (signature_key, status, created_at) VALUES (?, 'sending', ?)"
    ).bind(key, nowIso()).run();
    if (claim.meta?.changes) {
      try {
        const phoneDigits = String(env.TIP_NOTIFICATION_PHONE).replace(/\D/g, '');
        const phone = phoneDigits.length === 10 ? `+1${phoneDigits}` : `+${phoneDigits}`;
        const label = invoice.invoiceNumber ? `Invoice #${invoice.invoiceNumber}` : 'An invoice';
        const dateLabel = eventDate ? ` for ${eventDate}` : '';
        const sms = await fetcher(`${SMS_BLAST_URL}/api/conversations/reply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'X-Admin-Token': env.SMS_BLAST_ADMIN_TOKEN },
          body: JSON.stringify({ phone, message: `${label}${dateLabel} was signed by ${name} (${invoice.clientName || 'client'}).` })
        });
        if (!sms.ok) throw new Error(`Signature SMS failed: ${sms.status}`);
        await env.PAYMENT_DB.prepare("UPDATE invoice_signature_alerts SET status = 'sent' WHERE signature_key = ?")
          .bind(key).run();
      } catch (error) {
        await env.PAYMENT_DB.prepare("DELETE FROM invoice_signature_alerts WHERE signature_key = ? AND status = 'sending'")
          .bind(key).run();
        throw error;
      }
    }
  } catch (error) {
    console.error('Invoice signature SMS error', invoiceId, error);
    return corsJson({ ok: true, invoice, notificationFailed: true });
  }
  return corsJson({ ok: true, invoice });
}


// --- Square --------------------------------------------------------------

async function squarePaymentForIntent(env, intent) {
  // A successful Square response can precede our D1 update. Check Square
  // before accepting another token so a retry does not create a second charge.
  const query = new URLSearchParams({
    begin_time: intent.createdAt,
    location_id: env.SQUARE_LOCATION_ID,
    total: String(intent.amountCents),
    limit: '100'
  });
  for (let page = 0; page < 5; page++) {
    const response = await fetch(`${squareBase(env)}/v2/payments?${query}`, {
      headers: {
        authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
        'square-version': env.SQUARE_API_VERSION || '2026-07-15'
      }
    });
    if (!response.ok) throw new Error('Unable to verify earlier Square payments. Please try again later.');
    const data = await response.json();
    const payment = (data.payments || []).find(item =>
      item.reference_id === intent.id && item.location_id === env.SQUARE_LOCATION_ID &&
      item.total_money?.amount === intent.amountCents && item.total_money?.currency === intent.currency &&
      ['COMPLETED', 'APPROVED', 'PENDING'].includes(item.status));
    if (payment) return payment;
    if (!data.cursor) return null;
    query.set('cursor', data.cursor);
  }
  throw new Error('Unable to finish checking earlier Square payments. Please try again later.');
}

async function squareAttemptKey(intentId, sourceId) {
  // The payment token is unique to this attempt. Repeating that same token
  // keeps the same key; a newly tokenized card/wallet gets a different key.
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sourceId));
  const suffix = Array.from(new Uint8Array(bytes)).slice(0, 5)
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `p-${intentId.replaceAll('-', '')}-${suffix}`;
}

async function createSquarePayment(request, env) {
  const body = await request.json();
  const intentId = safeString(body.intentId, 100);
  const sourceId = safeString(body.sourceId, 500);
  if (!intentId || !sourceId) return json({ error: "Missing payment information." }, 400);

  const intent = await getIntent(env, intentId);
  if (!intent) return json({ error: "Payment intent not found." }, 404);
  if (intent.status === "PAID") {
    return json({ ok: true, alreadyPaid: true, paymentId: intent.providerPaymentId || intent.providerOrderId });
  }
  if (intent.status !== "OPEN") return json({ error: "Payment intent is not payable." }, 409);

  // The previous attempt may have reached Square even if our local update or
  // response failed. Reconcile it before creating another payment attempt.
  let previous;
  try { previous = await squarePaymentForIntent(env, intent); }
  catch (error) { return json({ error: error.message }, 503); }
  if (previous?.status === 'COMPLETED') {
    await markIntentPaid(env, { intentId: intent.id, provider: 'square', paymentId: previous.id });
    return json({ ok: true, alreadyPaid: true, paymentId: previous.id, status: 'COMPLETED' });
  }
  if (previous) return json({ error: 'A previous payment is still processing. Please wait before trying again.' }, 409);

  const payload = {
    source_id: sourceId,
    idempotency_key: await squareAttemptKey(intent.id, sourceId),
    amount_money: { amount: intent.amountCents, currency: intent.currency },
    location_id: env.SQUARE_LOCATION_ID,
    autocomplete: true,
    reference_id: intent.id,
    note: [intent.title, intent.description].filter(Boolean).join(" — ").slice(0, 500)
  };

  const response = await fetch(`${squareBase(env)}/v2/payments`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
      "content-type": "application/json",
      "square-version": env.SQUARE_API_VERSION || "2026-07-15"
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json();

  await insertEvent(env, {
    intentId: intent.id,
    eventType: response.ok ? "SQUARE_PAYMENT_CREATED" : "SQUARE_PAYMENT_ERROR",
    provider: "square",
    providerId: data?.payment?.id || null,
    amountCents: intent.amountCents,
    payload: data
  });

  if (!response.ok) {
    console.error("Square error", JSON.stringify(data));
    const message = data?.errors?.[0]?.detail || "Square payment failed.";
    return json({ error: message }, response.status);
  }

  const paymentId = data.payment?.id;

  if (data.payment?.status === "COMPLETED") {
    await markIntentPaid(env, { intentId: intent.id, provider: "square", paymentId });
  }

  return json({ ok: true, paymentId, status: data.payment?.status });
}

// Square webhook signature: base64(HMAC-SHA256(signatureKey, notificationUrl + rawBody))
async function verifySquareSignature(rawBody, signatureHeader, signatureKey, notificationUrl) {
  if (!signatureHeader || !signatureKey) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(signatureKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(notificationUrl + rawBody));
  const computed = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return computed === signatureHeader;
}

async function handleSquareWebhook(request, env) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-square-hmacsha256-signature");
  const notificationUrl = env.SQUARE_WEBHOOK_URL || new URL(request.url).toString();

  const valid = await verifySquareSignature(rawBody, signature, env.SQUARE_WEBHOOK_SIGNATURE_KEY, notificationUrl);
  if (!valid) {
    console.error("Square webhook signature verification failed");
    return json({ error: "Invalid signature." }, 401);
  }

  const body = safeJsonParse(rawBody, null);
  if (!body || !body.event_id) return json({ error: "Malformed event." }, 400);

  const isNew = await claimWebhookEvent(env, { id: body.event_id, provider: "square", eventType: body.type, payload: body });
  if (!isNew) return json({ ok: true, duplicate: true });

  const payment = body?.data?.object?.payment;
  if (payment && payment.status === "COMPLETED") {
    let intent = payment.reference_id ? await getIntent(env, payment.reference_id) : null;
    if (!intent) intent = await getIntentByProviderPaymentId(env, payment.id);
    if (intent) {
      await markIntentPaid(env, { intentId: intent.id, provider: "square", paymentId: payment.id });
    }
  }

  return json({ ok: true });
}

// --- PayPal ----------------------------------------------------------------

async function paypalAccessToken(env) {
  const auth = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`);
  const response = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
    method: "POST",
    headers: { authorization: `Basic ${auth}`, "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials"
  });
  const data = await response.json();
  if (!response.ok) {
    console.error("PayPal OAuth error", data);
    throw new Error("PayPal authentication failed.");
  }
  return data.access_token;
}

async function createPayPalOrder(request, env) {
  const body = await request.json();
  const intentId = safeString(body.intentId, 100);
  const intent = await getIntent(env, intentId);

  if (!intent) return json({ error: "Payment intent not found." }, 404);
  if (intent.status === "PAID") return json({ error: "This payment is already complete." }, 409);
  if (intent.status !== "OPEN") return json({ error: "Payment intent is not payable." }, 409);

  const token = await paypalAccessToken(env);

  const purchaseUnit = {
    reference_id: intent.id,
    custom_id: intent.id,
    amount: { currency_code: intent.currency, value: (intent.amountCents / 100).toFixed(2) },
    description: [intent.title, intent.description].filter(Boolean).join(" — ").slice(0, 127)
  };
  if (intent.type === "invoice" && intent.reference) {
    purchaseUnit.invoice_id = intent.reference.slice(0, 127);
  }

  const response = await fetch(`${paypalBase(env)}/v2/checkout/orders`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "paypal-request-id": `intent-${intent.id}` },
    body: JSON.stringify({ intent: "CAPTURE", purchase_units: [purchaseUnit] })
  });

  const data = await response.json();

  await insertEvent(env, {
    intentId: intent.id,
    eventType: response.ok ? "PAYPAL_ORDER_CREATED" : "PAYPAL_ORDER_ERROR",
    provider: "paypal",
    providerId: data?.id || null,
    amountCents: intent.amountCents,
    payload: data
  });

  if (!response.ok) {
    console.error("PayPal create order error", JSON.stringify(data));
    return json({ error: "Unable to create PayPal order." }, response.status);
  }

  await env.PAYMENT_DB.prepare(`UPDATE payment_intents SET provider_order_id = ?, updated_at = ? WHERE id = ?`)
    .bind(data.id, nowIso(), intent.id).run();

  return json({ id: data.id });
}

async function capturePayPalOrder(request, orderId, env) {
  const body = await request.json();
  const intentId = safeString(body.intentId, 100);
  const intent = await getIntent(env, intentId);

  if (!intent) return json({ error: "Payment intent not found." }, 404);
  if (intent.status === "PAID") return json({ ok: true, alreadyPaid: true, id: intent.providerOrderId || orderId });
  if (intent.providerOrderId && intent.providerOrderId !== orderId) {
    return json({ error: "PayPal order does not match this payment." }, 409);
  }

  const token = await paypalAccessToken(env);
  const response = await fetch(`${paypalBase(env)}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "paypal-request-id": `capture-${orderId}` }
  });

  const data = await response.json();
  const captureId = data?.purchase_units?.[0]?.payments?.captures?.[0]?.id || null;

  await insertEvent(env, {
    intentId: intent.id,
    eventType: response.ok ? "PAYPAL_ORDER_CAPTURED" : "PAYPAL_CAPTURE_ERROR",
    provider: "paypal",
    providerId: captureId || orderId,
    amountCents: intent.amountCents,
    payload: data
  });

  if (!response.ok) {
    console.error("PayPal capture error", JSON.stringify(data));
    return json({ error: "Unable to capture PayPal order." }, response.status);
  }

  if (data.status === "COMPLETED") {
    await markIntentPaid(env, { intentId: intent.id, provider: "paypal", paymentId: captureId, orderId });
  }

  return json({ ok: true, id: captureId || data.id, orderId: data.id, status: data.status });
}

// PayPal webhook verification via their server-to-server verify-webhook-signature API
// (avoids re-implementing their certificate-chain crypto ourselves).
async function verifyPayPalSignature(request, rawBody, env) {
  const token = await paypalAccessToken(env);
  const verifyBody = {
    auth_algo: request.headers.get("paypal-auth-algo"),
    cert_url: request.headers.get("paypal-cert-url"),
    transmission_id: request.headers.get("paypal-transmission-id"),
    transmission_sig: request.headers.get("paypal-transmission-sig"),
    transmission_time: request.headers.get("paypal-transmission-time"),
    webhook_id: env.PAYPAL_WEBHOOK_ID,
    webhook_event: safeJsonParse(rawBody, {})
  };

  const response = await fetch(`${paypalBase(env)}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(verifyBody)
  });

  const data = await response.json();
  return data.verification_status === "SUCCESS";
}

async function handlePayPalWebhook(request, env) {
  const rawBody = await request.text();
  const rebuiltRequest = new Request(request.url, { method: "POST", headers: request.headers });

  const valid = await verifyPayPalSignature(rebuiltRequest, rawBody, env);
  if (!valid) {
    console.error("PayPal webhook signature verification failed");
    return json({ error: "Invalid signature." }, 401);
  }

  const body = safeJsonParse(rawBody, null);
  if (!body || !body.id) return json({ error: "Malformed event." }, 400);

  const isNew = await claimWebhookEvent(env, { id: body.id, provider: "paypal", eventType: body.event_type, payload: body });
  if (!isNew) return json({ ok: true, duplicate: true });

  if (body.event_type === "PAYMENT.CAPTURE.COMPLETED") {
    const capture = body?.resource;
    const intentId = capture?.custom_id || capture?.supplementary_data?.related_ids?.order_id;
    let intent = intentId ? await getIntent(env, intentId) : null;
    if (!intent && capture?.id) intent = await getIntentByProviderPaymentId(env, capture.id);
    if (intent) {
      await markIntentPaid(env, { intentId: intent.id, provider: "paypal", paymentId: capture?.id });
    }
  }

  return json({ ok: true });
}

// --- Admin -----------------------------------------------------------------

async function listTransactions(request, env) {
  if (!requireBearer(request, env.ADMIN_API_KEY)) {
    return json({ error: "Unauthorized." }, 401);
  }

  const url = new URL(request.url);
  const requestedLimit = Number(url.searchParams.get("limit") || 200);
  const requestedOffset = Number(url.searchParams.get("offset") || 0);
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 500) : 200;
  const offset = Number.isFinite(requestedOffset) ? Math.max(Math.trunc(requestedOffset), 0) : 0;

  const [rows, countRow] = await Promise.all([
    env.PAYMENT_DB.prepare(`
      SELECT * FROM payment_intents
      WHERE status = 'PAID'
        AND (type != 'song_request' OR (provider IN ('square', 'paypal') AND provider_payment_id IS NOT NULL AND provider_payment_id != ''))
      ORDER BY paid_at DESC LIMIT ? OFFSET ?
    `).bind(limit, offset).all(),
    env.PAYMENT_DB.prepare(`SELECT COUNT(*) AS total FROM payment_intents
      WHERE status = 'PAID'
        AND (type != 'song_request' OR (provider IN ('square', 'paypal') AND provider_payment_id IS NOT NULL AND provider_payment_id != ''))`).first()
  ]);

  const transactions = (rows.results || []).map(serializeIntent);

  // Enrich the manager view with the actual funding method when the processor
  // recorded it (Cash App Pay, Venmo, card brand/last4, etc.). We only surface
  // non-confidential processor response fields already stored in payment_events.
  if (transactions.length) {
    const ids = transactions.map((t) => t.id);
    const placeholders = ids.map(() => "?").join(",");
    const events = await env.PAYMENT_DB.prepare(`
      SELECT intent_id, event_type, provider, payload_json, created_at
      FROM payment_events
      WHERE intent_id IN (${placeholders})
      ORDER BY created_at DESC
    `).bind(...ids).all();

    const byIntent = new Map();
    for (const event of (events.results || [])) {
      if (!byIntent.has(event.intent_id)) byIntent.set(event.intent_id, []);
      byIntent.get(event.intent_id).push(event);
    }

    for (const tx of transactions) {
      let method = tx.provider === "square" ? "Square" : tx.provider === "paypal" ? "PayPal" : (tx.provider || null);
      const details = {};
      for (const event of (byIntent.get(tx.id) || [])) {
        const payload = safeJsonParse(event.payload_json, {});
        const payment = payload?.payment || payload?.data?.object?.payment || null;
        if (payment) {
          const card = payment?.card_details?.card || {};
          const wallet = payment?.wallet_details || {};
          if (payment.source_type === "WALLET" && wallet.brand === "CASH_APP") {
            method = "Cash App Pay";
            if (wallet.cash_app_details?.buyer_cashtag) details.cashTag = wallet.cash_app_details.buyer_cashtag;
            if (wallet.cash_app_details?.buyer_full_name) details.accountName = wallet.cash_app_details.buyer_full_name;
          } else if (payment?.card_details?.wallet_type === "APPLE_PAY") {
            method = "Apple Pay";
          } else if (payment.source_type === "CARD") {
            method = "Card";
          } else if (payment.source_type && !method) {
            method = String(payment.source_type).replaceAll("_", " ");
          }
          if (card.card_brand) details.cardBrand = card.card_brand;
          if (card.last_4) details.last4 = card.last_4;
          if (payment.receipt_url) details.receiptUrl = payment.receipt_url;
        }

        const source = payload?.payment_source || {};
        if (source.venmo) {
          method = "Venmo";
          if (source.venmo.user_name) details.venmoUser = source.venmo.user_name;
          if (source.venmo.email_address) details.payerEmail = source.venmo.email_address;
        } else if (source.paypal) {
          method = "PayPal";
          if (source.paypal.email_address) details.payerEmail = source.paypal.email_address;
        } else if (source.card) {
          method = "Card";
          if (source.card.brand) details.cardBrand = source.card.brand;
          if (source.card.last_digits) details.last4 = source.card.last_digits;
        }
      }
      tx.paymentMethod = method;
      tx.paymentDetails = details;
    }
  }

  return json({
    transactions,
    total: Number(countRow?.total || 0),
    limit,
    offset
  });
}

// --- Router ------------------------------------------------------------

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, "") || "/";

  try {
    if (["/invoices/pay-link", "/invoices/business-pay-link", "/invoices/business-status", "/invoices/personal-status", "/invoices/sign"].includes(path) && request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "Content-Type"
        }
      });
    }

    if (path === "/invoices/pay-link" && request.method === "POST") {
      return await createInvoicePayLink(request, env, "rick-parma");
    }

    if (path === "/invoices/sign" && request.method === "POST") {
      return await signInvoice(request, env);
    }

    if (path === "/invoices/business-pay-link" && request.method === "POST") {
      return await createInvoicePayLink(request, env, "parma-entertainment-group-llc");
    }

    if (path === "/invoices/business-status" && request.method === "GET") {
      const invoiceId = safeString(new URL(request.url).searchParams.get('invoiceId'), 100);
      if (!invoiceId) return corsJson({ error: 'Missing invoiceId.' }, 400);
      try {
        return corsJson(await reconcileBusinessInvoice(env, invoiceId));
      } catch (error) {
        return corsJson({ error: error.message || 'Business payment status is unavailable.' }, error.status || 503);
      }
    }

    if (path === "/invoices/personal-status" && request.method === "GET") {
      const invoiceId = safeString(new URL(request.url).searchParams.get('invoiceId'), 100);
      if (!invoiceId) return corsJson({ error: 'Missing invoiceId.' }, 400);
      try {
        return corsJson(await reconcilePersonalInvoice(env, invoiceId));
      } catch (error) {
        return corsJson({ error: error.message || 'Payment status is unavailable.' }, error.status || 503);
      }
    }

        if (path === "/invoices/booking-sync" && request.method === "OPTIONS") {
                return new Response(null, {
                          headers: {
                                      "access-control-allow-origin": "*",
                                      "access-control-allow-methods": "POST, OPTIONS",
                                      "access-control-allow-headers": "Content-Type"
                          }
                });
        }

        if (path === "/invoices/booking-sync" && request.method === "POST") {
                return await syncBookingInvoice(request, env);
        }

    
        if (path === "/invoices/send-text" && request.method === "OPTIONS") {
                return new Response(null, {
                          headers: {
                                      "access-control-allow-origin": "*",
                                      "access-control-allow-methods": "POST, OPTIONS",
                                      "access-control-allow-headers": "Content-Type"
                          }
                });
        }

        if (path === "/invoices/send-text" && request.method === "POST") {
                return await sendInvoiceText(request, env);
        }

    if (path === "/config" && request.method === "GET") {
      return json({
        square: {
          environment: env.SQUARE_ENV || "sandbox",
          applicationId: env.SQUARE_APP_ID || "",
          locationId: env.SQUARE_LOCATION_ID || ""
        },
        paypal: {
          environment: env.PAYPAL_ENV || "sandbox",
          clientId: env.PAYPAL_CLIENT_ID || ""
        },
        products: {
          vocalTutorialPriceCents: Number(env.VOCAL_TUTORIAL_PRICE_CENTS || 2000),
          tipMinCents: Number(env.TIP_MIN_CENTS || 100),
          songRequestMinCents: Number(env.SONG_REQUEST_MIN_CENTS || 500)
        }
      });
    }

    if (path === "/intents/public" && request.method === "POST") {
      return await createPublicIntent(request, env);
    }

    if (path === "/song-free-alert" && request.method === "POST") {
      return await sendFreeSongAlert(request, env);
    }

    if (path === "/integrations/intents" && request.method === "POST") {
      return await createIntegrationIntent(request, env);
    }

    const getIntentMatch = path.match(/^\/intents\/([^/]+)$/);
    if (getIntentMatch && request.method === "GET") {
      const intent = await getIntent(env, decodeURIComponent(getIntentMatch[1]));
      return intent ? json({ intent }) : json({ error: "Payment intent not found." }, 404);
    }

    if (path === "/square/pay" && request.method === "POST") {
      return await createSquarePayment(request, env);
    }

    if (path === "/webhooks/square" && request.method === "POST") {
      return await handleSquareWebhook(request, env);
    }

    if (path === "/paypal/orders" && request.method === "POST") {
      return await createPayPalOrder(request, env);
    }

    const paypalCapture = path.match(/^\/paypal\/orders\/([^/]+)\/capture$/);
    if (paypalCapture && request.method === "POST") {
      return await capturePayPalOrder(request, decodeURIComponent(paypalCapture[1]), env);
    }

    if (path === "/webhooks/paypal" && request.method === "POST") {
      return await handlePayPalWebhook(request, env);
    }

    if (path === "/admin/transactions" && request.method === "GET") {
      return await listTransactions(request, env);
    }

    if (path === "/admin/retry-fulfillment" && request.method === "POST") {
      return await retryFulfillment(request, env);
    }

    return json({ error: "Not found." }, 404);
  } catch (error) {
    console.error("Payment hub error", error);
    return json({ error: error.message || "Unexpected error." }, 400);
  }
}
