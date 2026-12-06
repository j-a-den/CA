// Test-mode connectivity probe. Creates and expires one unpaid Stripe Checkout
// Session; never creates local bookings or charges a card. Run before starting
// your own ngrok tunnel. The application's normal port 3000 is left alone.
require('dotenv').config({path:require('path').join(__dirname,'../.env'),quiet:true});
const {spawn}=require('node:child_process');
const config=require('../config/stripe');
const service=require('../services/paymentService');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

(async()=>{
  const stripe=config.getStripe(),origin=config.baseUrl();
  if(!origin.startsWith('https://'))throw new Error('Set APP_BASE_URL to your ngrok HTTPS address first.');
  const balance=await stripe.balance.retrieve();
  if(balance.livemode!==false)throw new Error('The probe requires Stripe test mode.');
  const endpoints=await stripe.webhookEndpoints.list({limit:100});
  const endpoint=endpoints.data.find(row=>row.status==='enabled' && [origin+'/webhooks/stripe',origin+'/payments/webhook'].includes(row.url));
  if(!endpoint)throw new Error('Register the ngrok webhook endpoint in Stripe test mode first.');
  const events=['checkout.session.completed','checkout.session.expired','payment_intent.payment_failed'];
  if(!endpoint.enabled_events.includes('*') && events.some(event=>!endpoint.enabled_events.includes(event))) {
    await stripe.webhookEndpoints.update(endpoint.id,{enabled_events:[...new Set([...endpoint.enabled_events,...events])]});
    console.log('Added missing payment event subscriptions to the existing test endpoint.');
  }
  const app=require('../app');
  const server=app.listen(3001,'127.0.0.1');
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  let tunnel,probe,received=false;
  const original=service.handleEvent;
  service.handleEvent=async event=>{
    await original(event);
    if(probe && event.type==='checkout.session.expired' && event.data.object.id===probe.id)received=true;
  };
  try {
    tunnel=spawn('ngrok',['http','http://127.0.0.1:3001','--url='+origin,'--log=stdout'],{windowsHide:true,stdio:['ignore','ignore','pipe']});
    let spawnError;
    tunnel.on('error',error=>{spawnError=error;});
    tunnel.stderr.on('data',()=>{});
    let ready=false;
    for(let attempt=0;attempt<60;attempt++) {
      if(spawnError || tunnel.exitCode!==null)throw new Error('ngrok could not start. Check the ngrok installation, authtoken, and domain.');
      try {
        const response=await fetch('http://127.0.0.1:4040/api/tunnels',{signal:AbortSignal.timeout(1000)});
        const data=await response.json();
        ready=data.tunnels.some(row=>row.public_url===origin && String(row.config.addr).includes('3001'));
        if(ready)break;
      } catch(_) { /* The agent may still be connecting. */ }
      await pause(500);
    }
    if(!ready)throw new Error('ngrok did not become ready. Check its authtoken and configured domain.');
    const invalid=await fetch(endpoint.url,{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(10000)});
    if(invalid.status!==400)throw new Error('The public webhook did not reject an unsigned request as expected.');
    probe=await stripe.checkout.sessions.create({mode:'payment',allowed_payment_method_types:['card'],
      client_reference_id:'petcare-webhook-probe',expires_at:Math.floor(Date.now()/1000)+31*60,
      payment_intent_data:{metadata:{application:'PetCareAppWebhookProbe'}},
      line_items:[{quantity:1,price_data:{currency:'sgd',unit_amount:50,product_data:{name:'PetCareApp unpaid webhook connectivity probe'}}}],
      metadata:{application:'PetCareAppWebhookProbe'},success_url:origin+'/payments',cancel_url:origin+'/payments'});
    await stripe.checkout.sessions.expire(probe.id);
    for(let attempt=0;attempt<90 && !received;attempt++)await pause(500);
    if(!received)throw new Error('Stripe delivery was not verified. Check the endpoint signing secret and test-mode delivery log.');
    console.log('PASS: real Stripe test event reached the application through ngrok and passed signature verification.');
    console.log('PASS: unsigned requests were rejected. No card was charged and no local bookings were created.');
  } finally {
    service.handleEvent=original;
    if(probe) {try{await stripe.checkout.sessions.expire(probe.id);}catch(_) { /* Already expired. */ }}
    if(tunnel && tunnel.exitCode===null)tunnel.kill();
    await new Promise(resolve=>server.close(resolve));
    await require('../config/db').promise().end();
  }
})().catch(error=>{
  const message=String(error.message || '').replace(/(?:sk_(?:test|live)_|whsec_)[A-Za-z0-9_]+/g,'[secret redacted]');
  console.error('Webhook verification failed:',error.type || error.code || 'error',message);
  process.exitCode=1;
});
