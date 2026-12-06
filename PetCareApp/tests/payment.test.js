const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const ejs=require('ejs');

test('Checkout retry keys stay stable for identical parameters and change with expiry or return URLs',()=>{
  const {checkoutKey}=require('../services/paymentService');
  const params={mode:'payment',expires_at:2000000000,success_url:'https://example.com/payments/success'};
  assert.equal(checkoutKey(1,params),checkoutKey(1,{...params}));
  assert.notEqual(checkoutKey(1,params),checkoutKey(1,{...params,expires_at:2000000001}));
  assert.notEqual(checkoutKey(1,params),checkoutKey(1,{...params,success_url:'https://other.example/payments/success'}));
  assert.notEqual(checkoutKey(1,params),checkoutKey(2,params));
});

test('payment views expose invoices only after a successful payment and keep retry controls separate',async()=>{
  const data={session:{user:{id:2,role:'user',name:'Amy'}},notice:[],csrf:'fixture-token'};
  const booking={booking_id:1,service_name:'Care <script>',pet_name:'Hammy',start_at:'2037-02-01 10:00:00',end_at:'2037-02-01 11:00:00',price:'25.10',status:'pending'};
  for(const status of ['pending','failed','paid','refunded']) {
    const payment={payment_id:1,amount:'25.10',payment_status:status,payment_date:['paid','refunded'].includes(status)?'2037-01-01 09:00:00':null,provider_reference:'cs_test_fixture',bookings:[booking]};
    const html=await ejs.renderFile(path.join(__dirname,'../views/payment.ejs'),{...data,payment});
    assert.ok(!html.includes('Care <script>'));
    assert.equal(html.includes('href="/invoices/1"'),['paid','refunded'].includes(status));
    assert.equal(html.includes('Continue to Stripe'),['pending','failed'].includes(status));
  }
  const cancelled={payment_id:1,amount:'25.10',payment_status:'failed',payment_date:null,provider_reference:null,bookings:[{...booking,status:'cancelled'}]};
  const html=await ejs.renderFile(path.join(__dirname,'../views/payment.ejs'),{...data,payment:cancelled});
  assert.ok(html.includes('/payments/1/retry'));
  const empty=await ejs.renderFile(path.join(__dirname,'../views/payments.ejs'),{...data,payments:[]});
  assert.match(empty,/No payment checkouts yet/);
});

test('Stripe configuration rejects live keys and unsafe application origins without making network calls',()=>{
  const config=require('../config/stripe');
  const previous={key:process.env.STRIPE_SECRET_KEY,secret:process.env.STRIPE_WEBHOOK_SECRET,url:process.env.APP_BASE_URL};
  try {
    process.env.STRIPE_SECRET_KEY='sk_live_rejected_fixture';
    assert.throws(()=>config.getStripe(),/test payments are not configured/);
    process.env.STRIPE_SECRET_KEY='sk_test_local_fixture';delete process.env.STRIPE_WEBHOOK_SECRET;
    assert.throws(()=>config.getStripe(),/webhook is not configured/);
    for(const url of ['javascript:alert(1)','http://public.example','https://example.com/path','https://user:password@example.com']) {
      process.env.APP_BASE_URL=url;assert.throws(()=>config.baseUrl());
    }
    process.env.APP_BASE_URL='https://example.ngrok-free.app';assert.equal(config.baseUrl(),'https://example.ngrok-free.app');
  } finally {
    for(const [key,value] of Object.entries({STRIPE_SECRET_KEY:previous.key,STRIPE_WEBHOOK_SECRET:previous.secret,APP_BASE_URL:previous.url})) {
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  }
});
