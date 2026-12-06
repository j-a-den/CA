const Stripe=require('stripe');

module.exports=function fakeStripe() {
  const sessions=new Map(),intents=new Map(),keys=new Map();
  let sequence=0;
  const clone=value=>structuredClone(value);
  const client={
    webhooks:new Stripe('sk_test_local_fixture').webhooks,
    sessions,intents,requests:[],
    checkout:{sessions:{
      async create(params,options) {
        client.requests.push(structuredClone(params));
        if(keys.has(options.idempotencyKey)) {
          const previous=keys.get(options.idempotencyKey);
          if(previous.params!==JSON.stringify(params)) throw Object.assign(new Error('Idempotency parameters do not match'),{type:'StripeIdempotencyError',statusCode:400});
          return clone(sessions.get(previous.id));
        }
        const id='cs_test_local_'+(++sequence),intentId='pi_test_local_'+sequence;
        const session={id,metadata:params.metadata,client_reference_id:params.client_reference_id,
          livemode:false,mode:params.mode,status:'open',payment_status:'unpaid',currency:'sgd',
          amount_total:params.line_items.reduce((sum,row)=>sum+row.quantity*row.price_data.unit_amount,0),
          payment_intent:intentId,url:'https://checkout.stripe.com/c/'+id,created:Math.floor(Date.now()/1000),expires_at:params.expires_at};
        sessions.set(id,session); keys.set(options.idempotencyKey,{id,params:JSON.stringify(params)});
        intents.set(intentId,{id:intentId,status:'requires_payment_method',metadata:params.payment_intent_data.metadata});
        return clone(session);
      },
      async retrieve(id) {if(!sessions.has(id)) throw new Error('Unknown test session');return clone(sessions.get(id));},
      list() {return {async *[Symbol.asyncIterator](){for(const value of sessions.values()) yield clone(value);}};},
      async expire(id) {const session=sessions.get(id);if(session.status!=='open')throw new Error('Session cannot expire');session.status='expired';return clone(session);}
    }},
    paymentIntents:{async retrieve(id){if(!intents.has(id))throw new Error('Unknown test intent');return clone(intents.get(id));}},
    succeed(id) {const session=sessions.get(id);session.status='complete';session.payment_status='paid';intents.get(session.payment_intent).status='succeeded';},
    event(type,id) {return {id:'evt_local_'+sequence+'_'+type,type,livemode:false,created:Math.floor(Date.now()/1000),data:{object:{id}}};}
  };
  return client;
};
