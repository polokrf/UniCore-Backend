import z from 'zod';

export const createPayment = z.object({
  enrollmentId: z.string(),
});

/**
 * The callback URL embeds the durable PaymentAttempt token. `callbackToken`
 * remains optional so already-created legacy payments can still be completed.
 */
export const paymentCallback = z.object({
  paymentID: z.string('Valid paymentID is required').min(1),
  status: z.enum(['success', 'failure', 'cancel'], {
    message: 'Invalid payment status',
  }),
  callbackToken: z.string().uuid().optional(),
  merchantInvoiceNumber: z.string().optional(),
});
