import * as z from 'zod'

// Normalize once at the edge so registration, verification, resend and login
// all address the same account regardless of casing or accidental whitespace.
const email = z
  .string('plz only provide email')
  .trim()
  .toLowerCase()
  .max(254, 'email is too long')
  .pipe(z.email('plz only provide email'));

const otp = z
  .string('plz give valid 6 digit opt number')
  .trim()
  .regex(/^\d{6}$/, 'plz give valid 6 digit opt number');

export const registerPayload = z.object({
  name: z.string('not a string').trim().min(1, 'name is required').max(120, 'name is too long'),
  email,
  password: z.string().min(6, 'plz provide 6 digit pin number')
  
});

export const verifyEmailPayload = z.object({
  email,
  otp
});
export const ResendOtpPayload = z.object({
  email,
  
});

export const loginPayload = z.object({
  email,
  password: z.string().min(6, 'plz provide 6 digit pin number'),
});
