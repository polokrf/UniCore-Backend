import express from 'express'
import zodValid from '../../middleWear/zodValid';
import { authRateLimit } from '../../middleWear/rateLimit';
import { authController } from './auth.controller';
import { loginPayload, registerPayload, ResendOtpPayload, verifyEmailPayload } from './auth.zodValid';
import auth from '../../middleWear/auth';
const router = express.Router()



router.post('/register', zodValid(registerPayload), authRateLimit, authController.userRegister)
router.post('/email-verify', zodValid(verifyEmailPayload), authRateLimit, authController.registerEmailVerify)
router.post('/resend-otp', zodValid(ResendOtpPayload), authRateLimit, authController.reSendOtp)
router.post('/login',zodValid(loginPayload),authRateLimit,authController.userLogin)
router.post('/refresh', authController.refresh)
router.post('/logout', authController.logOut)


router.get('/profile',auth(),authController.myProfile)



export const authRouter = router;
