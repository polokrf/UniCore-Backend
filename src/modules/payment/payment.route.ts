import express from 'express'
import { paymentController } from './payment.controller';
import zodValid from '../../middleWear/zodValid';
import { createPayment } from './payment.zodValid';
import auth from '../../middleWear/auth';
import { publicApiRateLimit } from '../../middleWear/rateLimit';
import { Role } from '../../../generated/prisma/enums';
const router = express.Router()


router.post('/checkout/create',auth(Role.STUDENT),zodValid(createPayment),paymentController.checkoutPayment);
// Public browser redirect from bKash. It may trigger a paid gateway Query, so
// apply the shared public limiter; the service still re-validates every call.
router.get('/checkout/callback', publicApiRateLimit, paymentController.checkoutCallBack);

export const paymentRouter = router