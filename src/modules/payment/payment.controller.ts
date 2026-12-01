import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import response from '../../utils/clientResponse';
import { AppError } from '../../utils/AppError';
import { paymentService } from './payment.service';
import { paymentCallback } from './payment.zodValid';

const checkoutPayment = catchAsync(async (req: Request, res: Response) => {
  const user = req.user!;
  const paymentInit = await paymentService.checkoutPayment(
    req.body.enrollmentId,
    user,
  );

  response(res, {
    status: 201,
    success: true,
    message: 'checkout started successfully',
    data: paymentInit,
  });
});

const checkoutCallBack = catchAsync(async (req: Request, res: Response) => {
  const parsed = paymentCallback.safeParse(req.query);
  if (!parsed.success) {
    throw new AppError(
      400,
      parsed.error.issues[0]?.message ?? 'invalid callback data',
    );
  }

  const { redirectUrl } = await paymentService.checkoutCallBack(parsed.data);
  res.redirect(redirectUrl);
});

export const paymentController = {
  checkoutPayment,
  checkoutCallBack,
};
