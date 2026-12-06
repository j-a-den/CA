const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const mysql=require('mysql2/promise');
const database='petcare_payment_test_'+process.pid+'_'+Date.now();
process.env.DB_NAME=database;
process.env.STRIPE_SECRET_KEY='sk_test_local_fixture';
process.env.STRIPE_WEBHOOK_SECRET='whsec_signed_payment_fixture';
process.env.APP_BASE_URL='http://localhost:3000';
const pool=require('../config/db');
const db=pool.promise();
const bookings=require('../models/bookingModel');
const payments=require('../models/paymentModel');
const cart=require('../models/cartModel');
const service=require('../services/paymentService');

test('Stripe payment lifecycle with isolated MySQL and signed HTTP webhooks',async t=>{
  const stripe=require('./helpers/fakeStripe')();
  t.mock.method(require('../config/stripe'),'getStripe',()=>stripe);
  const config=pool.config.connectionConfig;
  const admin=await mysql.createConnection({host:config.host,user:config.user,password:config.password,multipleStatements:true});
  let server;
  try {
    await admin.query(fs.readFileSync(path.join(__dirname,'../Petcare_CA1.sql'),'utf8').replaceAll('Petcare_CA1',database));
    await admin.query(fs.readFileSync(path.join(__dirname,'../Petcare_CA2.sql'),'utf8').replace('USE Petcare_CA1;','USE `'+database+'`;'));
    await db.query("INSERT INTO services (name,cost,session_duration) VALUES ('Payment test service',25.10,60)");
    const app=require('../app');
    server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    async function prepare(date,times=['10:00'],user=2,pet=2) {
      for(const _ of times) await cart.add(user,pet,1);
      const items=await cart.list(user);
      return bookings.checkout(user,items.map((row,i)=>({cart_id:row.cart_id,cost:row.cost,duration:row.session_duration,start_at:date+'T'+times[i]})));
    }
    async function deliver(event,valid=true) {
      const payload=JSON.stringify(event);
      const signature=stripe.webhooks.generateTestHeaderString({payload,secret:valid?process.env.STRIPE_WEBHOOK_SECRET:'whsec_wrong'});
      return fetch(base+'/webhooks/stripe',{method:'POST',headers:{'content-type':'application/json','stripe-signature':signature},body:payload});
    }
    let first;
    await t.test('multiple pending bookings share one payment and cannot be manually confirmed',async()=>{
      first=await prepare('2037-02-01',['10:00','11:00']);
      const payment=await payments.get(first.paymentId,2);
      assert.equal(payment.amount,'50.20');assert.equal(payment.payment_status,'pending');assert.equal(payment.payment_date,null);
      assert.equal(payment.bookings.length,2);assert.ok(payment.bookings.every(row=>row.status==='pending'));
      assert.equal((await bookings.invoices(2)).length,0);
      assert.equal(await bookings.invoice(2,first.bookingIds[0]),undefined);
      assert.equal(await payments.get(first.paymentId,3),null);
      await assert.rejects(bookings.changeStatus(first.bookingIds[0],'confirmed','pending'),/Unpaid/);
      await assert.rejects(bookings.changeStatus(first.bookingIds[0],'completed','pending'),/Unpaid/);
      await assert.rejects(bookings.changeStatus(first.bookingIds[0],'cancelled','pending'),/Unpaid/);
      const result=await service.ensureSession(first.paymentId,2);
      assert.equal(result.session.amount_total,5020);assert.equal(result.session.currency,'sgd');
      assert.deepEqual(stripe.requests[0].allowed_payment_method_types,['card']);
      assert.equal(stripe.requests[0].line_items.length,2);
      await service.ensureSession(first.paymentId,2);
      assert.equal(stripe.requests.length,1);
      assert.equal((await bookings.availability('2037-02-01',60)).find(row=>row.time==='10:00').available,false);
    });
    await t.test('signature and amount checks prevent confirmation; decline can later succeed once',async()=>{
      const payment=await payments.get(first.paymentId,2);
      const session=stripe.sessions.get(payment.provider_reference);
      let response=await deliver(stripe.event('checkout.session.completed',session.id),false);
      assert.equal(response.status,400);
      stripe.intents.get(session.payment_intent).status='requires_payment_method';
      response=await deliver(stripe.event('payment_intent.payment_failed',session.payment_intent));
      assert.equal(response.status,200);
      assert.equal((await payments.get(first.paymentId,2)).payment_status,'failed');
      assert.ok((await payments.get(first.paymentId,2)).bookings.every(row=>row.status==='pending'));
      const resumed=await service.retry(first.paymentId,2);
      assert.equal(resumed.session.id,session.id);
      stripe.succeed(session.id);
      const success=stripe.event('checkout.session.completed',session.id);
      // A browser return is read-only, even when Stripe is already paid.
      let login=await fetch(base+'/login',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'username=amy&password=user123',redirect:'manual'});
      const cookie=login.headers.get('set-cookie').split(';')[0];
      response=await fetch(base+'/payments/success?session_id='+session.id,{headers:{cookie},redirect:'manual'});
      assert.equal(response.status,302);assert.equal((await payments.get(first.paymentId,2)).payment_status,'failed');
      session.amount_total++;
      response=await deliver(success);assert.equal(response.status,500);
      assert.equal((await payments.get(first.paymentId,2)).payment_status,'failed');
      session.amount_total--;
      response=await deliver(success);assert.equal(response.status,200);
      const settled=await payments.get(first.paymentId,2);
      assert.equal(settled.payment_status,'paid');assert.ok(settled.payment_date);
      assert.ok(settled.bookings.every(row=>row.status==='confirmed'));
      assert.equal((await bookings.invoices(2)).length,2);
      assert.equal((await bookings.invoice(2,first.bookingIds[0])).price,'25.10');
      await Promise.all([deliver(success),deliver(success)]);
      assert.equal((await payments.get(first.paymentId,2)).payment_date,settled.payment_date);
      assert.equal((await bookings.invoices(2)).length,2);
      stripe.intents.get(session.payment_intent).status='requires_payment_method';
      response=await deliver(stripe.event('payment_intent.payment_failed',session.payment_intent));assert.equal(response.status,200);
      assert.equal((await payments.get(first.paymentId,2)).payment_status,'paid');
    });
    await t.test('expiry frees slots and concurrent retries reuse bookings in only one replacement attempt',async()=>{
      const prepared=await prepare('2037-02-02');
      const {session}=await service.ensureSession(prepared.paymentId,2);
      await stripe.checkout.sessions.expire(session.id);
      let response=await deliver(stripe.event('checkout.session.expired',session.id));assert.equal(response.status,200);
      assert.equal((await payments.get(prepared.paymentId,2)).payment_status,'failed');
      assert.ok((await payments.get(prepared.paymentId,2)).bookings.every(row=>row.status==='cancelled'));
      assert.equal((await bookings.availability('2037-02-02',60)).find(row=>row.time==='10:00').available,true);
      const retries=await Promise.allSettled([service.retry(prepared.paymentId,2),service.retry(prepared.paymentId,2)]);
      assert.equal(retries.filter(result=>result.status==='fulfilled').length,1);
      const retry=retries.find(result=>result.status==='fulfilled').value;
      assert.notEqual(retry.payment.payment_id,prepared.paymentId);
      assert.deepEqual((await payments.get(retry.payment.payment_id,2)).bookings.map(row=>row.booking_id),prepared.bookingIds);
      assert.equal((await payments.get(prepared.paymentId)).payment_status,'failed');
      response=await deliver(stripe.event('checkout.session.expired',session.id));assert.equal(response.status,200);
      assert.ok((await payments.get(retry.payment.payment_id,2)).bookings.every(row=>row.status==='pending'));
    });
    await t.test('a taken slot prevents retry without creating another payment or booking',async()=>{
      const prepared=await prepare('2037-02-03');
      await service.ensureSession(prepared.paymentId,2);
      await service.cancel(prepared.paymentId,2);
      await db.query("INSERT INTO service_booking (user_id,pets_id,service_id,start_at,end_at,status,price) VALUES (3,3,1,'2037-02-03 10:00:00','2037-02-03 11:00:00','confirmed',25.10)");
      const [[before]]=await db.query('SELECT COUNT(*) AS total FROM payments');
      await assert.rejects(service.retry(prepared.paymentId,2),/slot has been taken/);
      const [[after]]=await db.query('SELECT COUNT(*) AS total FROM payments');assert.equal(after.total,before.total);
      assert.deepEqual((await payments.get(prepared.paymentId,2)).bookings.map(row=>row.booking_id),prepared.bookingIds);
    });
    await t.test('uncertain API responses and missing saved references recover the same provider Session',async()=>{
      const prepared=await prepare('2037-02-04');
      const original=stripe.checkout.sessions.create;
      let once=true;
      stripe.checkout.sessions.create=async(...args)=>{const value=await original(...args);if(once){once=false;throw new Error('Simulated response lost');}return value;};
      const {session}=await service.ensureSession(prepared.paymentId,2);
      stripe.checkout.sessions.create=original;
      await db.execute('UPDATE payments SET provider_reference=NULL WHERE payment_id=?',[prepared.paymentId]);
      const recovered=await service.ensureSession(prepared.paymentId,2);
      assert.equal(recovered.session.id,session.id);
      stripe.sessions.get(session.id).status='expired';
      await service.reconcile();
      assert.equal((await payments.get(prepared.paymentId,2)).payment_status,'failed');
      assert.ok((await payments.get(prepared.paymentId,2)).bookings.every(row=>row.status==='cancelled'));
    });
    await t.test('revenue counts paid completed bookings once and preserves legacy invoices',async()=>{
      await bookings.changeStatus(first.bookingIds[0],'completed','confirmed');
      assert.deepEqual(await bookings.dailyRevenue('2037-02-01'),{completedCount:1,totalRevenue:'25.10'});
      await bookings.changeStatus(first.bookingIds[1],'completed','confirmed');
      assert.deepEqual(await bookings.dailyRevenue('2037-02-01'),{completedCount:2,totalRevenue:'50.20'});
      await db.query("INSERT INTO service_booking (user_id,pets_id,service_id,start_at,end_at,status,price) VALUES (2,2,1,'2037-02-01 13:00:00','2037-02-01 14:00:00','completed',10.00)");
      assert.deepEqual(await bookings.dailyRevenue('2037-02-01'),{completedCount:3,totalRevenue:'60.20'});
      const legacy=(await bookings.invoices(2)).find(row=>row.payment_id===null);assert.ok(legacy);
      const unpaid=await prepare('2037-02-05');
      // Even an externally corrupted booking status must not inflate revenue.
      await db.execute("UPDATE service_booking SET status='completed' WHERE booking_id=?",[unpaid.bookingIds[0]]);
      assert.deepEqual(await bookings.dailyRevenue('2037-02-05'),{completedCount:0,totalRevenue:'0.00'});
      assert.equal(await bookings.invoice(2,unpaid.bookingIds[0]),undefined);
      assert.equal((await bookings.all({date:'2037-02-05',status:'completed',revenue:'1'})).bookings.length,0);
    });
    await t.test('a definitive provider validation failure releases unpaid reservations',async rejectionTest=>{
      const prepared=await prepare('2037-02-07');
      rejectionTest.mock.method(stripe.checkout.sessions,'create',async()=>{
        throw Object.assign(new Error('Invalid provider configuration'),{type:'StripeInvalidRequestError',statusCode:400});
      });
      await assert.rejects(service.ensureSession(prepared.paymentId,2),/unpaid slots have been released/);
      const payment=await payments.get(prepared.paymentId,2);
      assert.equal(payment.payment_status,'failed');
      assert.ok(payment.bookings.every(row=>row.status==='cancelled'));
    });
    await t.test('an open Stripe Session keeps its reservation until expiry, and late retries are rejected',async clockTest=>{
      let now=Date.parse('2037-02-06T09:25:00+08:00');
      clockTest.mock.method(Date,'now',()=>now);
      const prepared=await prepare('2037-02-06');
      const {session}=await service.ensureSession(prepared.paymentId,2);
      now=Date.parse('2037-02-06T09:35:00+08:00');
      await service.reconcile();
      assert.equal(stripe.sessions.get(session.id).status,'open');
      assert.ok((await payments.get(prepared.paymentId,2)).bookings.every(row=>row.status==='pending'));
      await service.cancel(prepared.paymentId,2);
      await assert.rejects(service.retry(prepared.paymentId,2),/32 minutes/);
    });
    await t.test('concurrent Session creation with changing expiry returns only one canonical payable URL',async raceTest=>{
      const prepared=await prepare('2037-02-08');
      let now=Date.now();
      raceTest.mock.method(Date,'now',()=>now);
      // Both callers may miss an in-flight provider response before the
      // winning Session reference is saved. Simulate that discovery window.
      raceTest.mock.method(stripe.checkout.sessions,'list',()=>({async *[Symbol.asyncIterator](){}}));
      const create=stripe.checkout.sessions.create;
      raceTest.mock.method(stripe.checkout.sessions,'create',async(...args)=>{
        now+=2000;
        const session=await create(...args);
        await new Promise(resolve=>setTimeout(resolve,25));
        return session;
      });
      const results=await Promise.all([service.ensureSession(prepared.paymentId,2),service.ensureSession(prepared.paymentId,2)]);
      assert.equal(results[0].session.id,results[1].session.id);
      const canonical=(await payments.get(prepared.paymentId,2)).provider_reference;
      assert.equal(results[0].session.id,canonical);
      const attempts=[...stripe.sessions.values()].filter(row=>row.metadata.local_payment_id===String(prepared.paymentId));
      assert.equal(attempts.length,2);
      assert.equal(attempts.filter(row=>row.status==='open').length,1);
      const unused=attempts.find(row=>row.id!==canonical);
      await service.handleEvent(stripe.event('checkout.session.expired',unused.id));
      assert.equal((await payments.get(prepared.paymentId,2)).payment_status,'pending');
      assert.deepEqual((await payments.get(prepared.paymentId,2)).bookings.map(row=>row.booking_id),prepared.bookingIds);
    });
  } finally {
    if(server)await new Promise(resolve=>server.close(resolve));
    await db.end();
    if(!/^petcare_payment_test_\d+_\d+$/.test(database))throw new Error('Unsafe test database name');
    await admin.query('DROP DATABASE IF EXISTS `'+database+'`');
    await admin.end();
  }
});
