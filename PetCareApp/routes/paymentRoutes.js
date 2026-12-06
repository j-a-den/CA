const router=require('express').Router();
const {isCustomer,isAdmin}=require('../middleware/auth');
const {verify}=require('../middleware/serviceSecurity');
const controller=require('../controllers/paymentController');
const service=require('../services/paymentService');
const action=handler=>async(req,res)=>{
  try {await handler(req,res);}
  catch(error){
    console.error('Payment request failed:',error.code || error.message);
    res.status(error.code?503:400).render('serviceError',{message:error.code?'Unable to complete payment processing. Please try again.':error.message});
  }
};
router.get('/payments',isCustomer,action(controller.index));
router.get('/payments/success',isCustomer,action(controller.success));
router.get('/payments/cancel',isCustomer,action(controller.returned));
router.get('/payments/:paymentId',isCustomer,action(controller.show));
router.post('/payments/:paymentId/resume',isCustomer,verify,action(controller.resume));
router.post('/payments/:paymentId/retry',isCustomer,verify,action(controller.retry));
router.post('/payments/:paymentId/cancel',isCustomer,verify,action(controller.cancel));
router.post('/admin/payments/:paymentId/cancel',isAdmin,verify,action(async(req,res)=>{
  await service.cancel(req.params.paymentId);
  req.flash('serviceNotice','Unpaid checkout closed and its reservations released.');
  res.redirect('/admin/bookings');
}));
module.exports=router;
