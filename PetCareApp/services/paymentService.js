const payments = require('../models/paymentModel');
const stripeConfig = require('../config/stripe');
const { cents } = require('../helpers/serviceValidation');
const crypto=require('node:crypto');

function localId(session) {
  if (session.metadata?.application !== 'PetCareApp') return null;
  return session.metadata.local_payment_id;
}

async function canonicalSession(paymentId,session,stripe) {
  const reference=await payments.bindReference(paymentId,session.id);
  if (reference===session.id) return session;
  // This Session was never returned to a customer. Retire it if a concurrent
  // request won the database compare-and-set with a different Session.
  if (session.status==='open' && session.payment_status!=='paid') {
    try { await stripe.checkout.sessions.expire(session.id); }
    catch (_) { /* Reconciliation can retry; only the canonical URL is exposed. */ }
  }
  return stripe.checkout.sessions.retrieve(reference);
}

function checkoutKey(paymentId,params) {
  // Expiry and return URLs can change between retries. Identical requests
  // share a key; changed requests must not reuse an incompatible Stripe key.
  const fingerprint=crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex');
  return 'petcare-checkout-v2-'+paymentId+'-'+fingerprint;
}

async function findSession(payment, stripe) {
  if (payment.provider_reference) return stripe.checkout.sessions.retrieve(payment.provider_reference);
  // Recover a Session created before a crash or timeout prevented saving its ID.
  for await (const session of stripe.checkout.sessions.list({limit:100})) {
    if (localId(session) === String(payment.payment_id)) {
      return canonicalSession(payment.payment_id,session,stripe);
    }
  }
  return null;
}

async function ensureSession(paymentId,userId,options={}) {
  const stripe = stripeConfig.getStripe();
  let payment = await payments.get(paymentId,userId);
  if (!payment || !payment.bookings.length) throw new Error('Payment not found.');
  if (['paid','refunded'].includes(payment.payment_status)) return { payment,session:null };
  let session = await findSession(payment,stripe);
  if (!session) {
    if (payment.bookings.some(row=>row.status!=='pending')) throw new Error('This checkout has expired. Retry through My Payments.');
    if (!options.closing && payment.bookings.some(row=>new Date(row.start_at.replace(' ','T')+'+08:00').getTime() < Date.now()+32*60000)) {
      const error=new Error('An appointment is now too close to start payment. Close this unpaid checkout and select a later appointment.');
      error.closeUnstartedCheckout=true;
      throw error;
    }
    const metadata = {application:'PetCareApp',local_payment_id:String(payment.payment_id)};
    try {
      const params={
        mode:'payment', allowed_payment_method_types:['card'], client_reference_id:String(payment.payment_id),
        metadata, payment_intent_data:{metadata},
        line_items:payment.bookings.map(row=>({quantity:1,price_data:{currency:'sgd',unit_amount:cents(row.price),product_data:{name:'Pet care appointment #'+row.booking_id}}})),
        success_url:stripeConfig.baseUrl()+'/payments/success?session_id={CHECKOUT_SESSION_ID}',
        cancel_url:stripeConfig.baseUrl()+'/payments/cancel?payment_id='+payment.payment_id,
        expires_at:Math.floor(Date.now()/1000)+31*60
      };
      session = await stripe.checkout.sessions.create(params,{idempotencyKey:checkoutKey(payment.payment_id,params)});
    } catch (error) {
      const safeMessage=String(error.message || '').replace(/(?:sk_(?:test|live)_|whsec_)[A-Za-z0-9_]+/g,'[secret redacted]');
      console.error('Stripe Checkout request failed:',error.type || error.code || 'error',safeMessage);
      // A concurrent request can create the same Session first. Never issue a
      // expose another Session when the outcome of creation is uncertain.
      session = await findSession(payment,stripe);
      if (!session) {
        if (error.type==='StripeInvalidRequestError' && error.statusCode===400 && error.code!=='idempotency_key_in_use') {
          await payments.release(payment.payment_id,null);
          throw new Error('Stripe rejected this checkout before payment started. The unpaid slots have been released. Review My Payments to retry.');
        }
        throw new Error('Unable to start Stripe Checkout yet. Your appointments are saved; resume from My Payments.',{cause:error});
      }
    }
    session=await canonicalSession(payment.payment_id,session,stripe);
  }
  if (session.livemode !== false || localId(session)!==String(payment.payment_id)) throw new Error('Checkout verification failed.');
  if (session.status==='expired' && session.payment_status!=='paid') {
    await payments.release(payment.payment_id,session.id);
    payment=await payments.get(payment.payment_id,userId);
  }
  return {payment,session};
}

async function retry(paymentId,userId) {
  const payment = await payments.get(paymentId,userId);
  if (!payment) throw new Error('Payment not found.');
  const stripe = stripeConfig.getStripe();
  const session = await findSession(payment,stripe);
  if (!session) {
    if (payment.payment_status==='failed' && payment.bookings.every(row=>row.status==='cancelled')) return ensureSession(await payments.retry(paymentId,userId),userId);
    return ensureSession(paymentId,userId);
  }
  // A declined card may be retried within the same open Checkout Session.
  if (session.status==='open') return {payment,session};
  if (session.payment_status==='paid' || session.status==='complete') throw new Error('Stripe has completed this checkout. Please wait for webhook confirmation.');
  if (session.status!=='expired') throw new Error('This payment is still being processed.');
  await payments.release(paymentId,session.id);
  const newId=await payments.retry(paymentId,userId);
  return ensureSession(newId,userId);
}

async function cancel(paymentId,userId) {
  const payment = await payments.get(paymentId,userId);
  if (!payment) throw new Error('Payment not found.');
  if (['paid','refunded'].includes(payment.payment_status)) throw new Error('A paid checkout cannot be cancelled here.');
  const stripe = stripeConfig.getStripe();
  let session=await findSession(payment,stripe);
  if (!session) {
    // First resolve any uncertain Session creation using the same idempotency
    // key. Do not release a reservation while a payable Session might exist.
    const result=await ensureSession(paymentId,userId,{closing:true});
    session=result.session;
  }
  if (session.status==='open') {
    try { session=await stripe.checkout.sessions.expire(session.id); }
    catch (_) { session=await stripe.checkout.sessions.retrieve(session.id); }
  }
  if (session.payment_status==='paid' || session.status==='complete') throw new Error('Payment has completed. Please wait for webhook confirmation.');
  if (session.status!=='expired') throw new Error('Unable to close Stripe Checkout. Please try again.');
  await payments.release(paymentId,session.id);
}

async function handleEvent(event) {
  if (event.livemode !== false) throw new Error('Only Stripe test events are accepted.');
  const stripe=stripeConfig.getStripe();
  if (['checkout.session.completed','checkout.session.expired'].includes(event.type)) {
    const session=await stripe.checkout.sessions.retrieve(event.data.object.id);
    const paymentId=localId(session);
    if (!paymentId) return;
    const payment=await payments.get(paymentId);
    if (payment?.provider_reference && payment.provider_reference!==session.id) {
      if (session.payment_status==='paid') console.error('Unlinked paid Checkout Session requires reconciliation:',session.id,paymentId);
      return;
    }
    if (event.type==='checkout.session.completed' && session.payment_status==='paid') {
      const paidAt=new Date((event.created*1000)+8*3600000).toISOString().slice(0,19).replace('T',' ');
      await payments.settle(paymentId,session,paidAt);
    } else if (session.status==='expired' && session.payment_status!=='paid') await payments.release(paymentId,session.id);
  } else if (event.type==='payment_intent.payment_failed') {
    const intent=await stripe.paymentIntents.retrieve(event.data.object.id);
    if (intent.metadata?.application!=='PetCareApp' || intent.status==='succeeded') return;
    const payment=await payments.get(intent.metadata.local_payment_id);
    if (!payment) return;
    const session=await findSession(payment,stripe);
    if (session && session.payment_status!=='paid' && session.payment_intent===intent.id) await payments.markFailed(payment.payment_id,session.id);
  }
}

let reconciling=false;
async function reconcile() {
  if (reconciling || !process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')) return;
  reconciling=true;
  try {
    for (const row of await payments.unresolved()) {
      try {
        await ensureSession(row.payment_id);
      }
      catch (error) {
        if (error.closeUnstartedCheckout) {
          try { await cancel(row.payment_id); }
          catch (closeError) { console.error('Unstarted payment reconciliation:',row.payment_id,closeError.code || closeError.message); }
        } else console.error('Payment reconciliation:',row.payment_id,error.code || error.message);
      }
    }
  } finally { reconciling=false; }
}

function startReconciliation() {
  const run=()=>reconcile().catch(error=>console.error('Payment reconciliation failed:',error.code || error.message));
  run();
  const timer=setInterval(run,60000);
  timer.unref();
  return timer;
}

module.exports={ensureSession,retry,cancel,handleEvent,reconcile,startReconciliation,checkoutKey};
