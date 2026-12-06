const payments=require('../models/paymentModel');
const service=require('../services/paymentService');

exports.index=async(req,res)=>res.render('payments',{payments:await payments.list(req.session.user.id)});
exports.show=async(req,res)=>{
  const payment=await payments.get(req.params.paymentId,req.session.user.id);
  if (!payment) return res.status(404).send('Payment not found.');
  res.set('Cache-Control','no-store');
  res.render('payment',{payment});
};
function redirectResult(res,result) {
  if (result.session?.status==='open' && result.session.url) return res.redirect(303,result.session.url);
  res.redirect('/payments/'+result.payment.payment_id);
}
exports.resume=async(req,res)=>redirectResult(res,await service.ensureSession(req.params.paymentId,req.session.user.id));
exports.retry=async(req,res)=>redirectResult(res,await service.retry(req.params.paymentId,req.session.user.id));
exports.cancel=async(req,res)=>{await service.cancel(req.params.paymentId,req.session.user.id);res.redirect('/payments/'+req.params.paymentId);};
exports.success=async(req,res)=>{
  const all=await payments.list(req.session.user.id);
  const payment=all.find(row=>row.provider_reference===req.query.session_id);
  if (!payment) return res.redirect('/payments');
  res.redirect('/payments/'+payment.payment_id);
};
exports.returned=async(req,res)=>{
  const payment=await payments.get(req.query.payment_id,req.session.user.id);
  if (!payment) return res.status(404).send('Payment not found.');
  req.flash('serviceNotice','You returned from Stripe. You can resume payment or close this unpaid checkout.');
  res.redirect('/payments/'+payment.payment_id);
};
