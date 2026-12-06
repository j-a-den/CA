const config=require('../config/stripe');
const service=require('../services/paymentService');
exports.receive=async(req,res)=>{
  let event;
  try {
    const secret=process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return res.status(503).send('Webhook is not configured.');
    event=config.getStripe().webhooks.constructEvent(req.body,req.headers['stripe-signature'],secret);
  } catch (_) { return res.status(400).send('Invalid webhook signature.'); }
  try {
    await service.handleEvent(event);
    res.json({received:true});
  } catch (error) {
    console.error('Stripe webhook processing failed:',event.id,error.code || error.message);
    // Do not acknowledge a failed database transaction. Stripe can retry it.
    res.status(500).send('Unable to process payment event.');
  }
};
