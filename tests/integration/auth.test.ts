import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../generated/prisma/enums';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import { createUser, uid } from '../helpers/factories';
import redisClient from '../../src/lib/redis';

const mailMocks = vi.hoisted(() => ({
  sendMail: vi.fn().mockResolvedValue({ accepted: ['test@example.test'] }),
}));

vi.mock('../../src/lib/nodemialer', () => ({
  default: { sendMail: mailMocks.sendMail },
}));

const cookiesFrom = (response: { headers: Record<string, unknown> }): string => {
  const setCookie = response.headers['set-cookie'];
  const values = Array.isArray(setCookie)
    ? (setCookie as string[])
    : typeof setCookie === 'string'
      ? [setCookie]
      : [];
  return values.map(value => value.split(';')[0]).join('; ');
};

const register = (email: string, password = 'Password123!') =>
  api().post('/api/auth/register').send({
    name: 'New Student',
    email,
    password,
  });

const getOtp = (email: string) =>
  redisClient.get(`verify-email-otp:${email}`);

const verify = (email: string, otp: string) =>
  api().post('/api/auth/email-verify').send({ email, otp });

describe('auth, OTP and JWT flows', () => {
  beforeEach(async () => {
    await resetDatabase();
    await redisClient.flushDb();
    mailMocks.sendMail.mockClear();
  });

  it('registers, emails an OTP, verifies it, and returns auth cookies', async () => {
    const email = `${uid('new')}@example.test`;

    const registerResponse = await register(email);
    expect(registerResponse.status).toBe(200);
    expect(registerResponse.body).toMatchObject({
      success: true,
      data: null,
    });
    expect(mailMocks.sendMail).toHaveBeenCalledOnce();

    const otp = await getOtp(email);
    expect(otp).toMatch(/^\d{6}$/);
    expect(await redisClient.get(`register-user-payload:${email}`)).toContain(
      email,
    );

    const verifyResponse = await verify(email, otp as string);
    expect(verifyResponse.status).toBe(200);
    expect(verifyResponse.body.data.user).toMatchObject({
      email,
      role: Role.USER,
      isEmailVerified: true,
    });
    expect(verifyResponse.body.data.user).not.toHaveProperty('password');
    expect(cookiesFrom(verifyResponse)).toContain('accessToken=');
    expect(cookiesFrom(verifyResponse)).toContain('refreshToken=');

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.isEmailVerified).toBe(true);
    expect(user.password).not.toBe('Password123!');
    expect(await getOtp(email)).toBeNull();

    const profile = await api()
      .get('/api/auth/profile')
      .set('Cookie', cookiesFrom(verifyResponse));
    expect(profile.status).toBe(200);
    expect(profile.body.data.email).toBe(email);
    expect(profile.body.data).not.toHaveProperty('password');
  });

  it('rejects invalid registration and verification payloads', async () => {
    const invalidEmail = await api().post('/api/auth/register').send({
      name: 'Bad Email',
      email: 'not-an-email',
      password: 'Password123!',
    });
    expect(invalidEmail.status).toBe(400);

    const shortPassword = await register(
      `${uid('short')}@example.test`,
      '123',
    );
    expect(shortPassword.status).toBe(400);

    const invalidOtp = await verify('person@example.test', '1234567');
    expect(invalidOtp.status).toBe(400);
  });

  it('normalizes email casing and whitespace across register, verify and login', async () => {
    const rawEmail = `${uid('case')}@Example.TEST`;
    const normalized = rawEmail.toLowerCase();

    expect((await register(`  ${rawEmail}  `)).status).toBe(200);

    const otp = await getOtp(normalized);
    expect(otp).toMatch(/^\d{6}$/);

    const verified = await verify(rawEmail.toUpperCase(), otp as string);
    expect(verified.status).toBe(200);
    expect(verified.body.data.user.email).toBe(normalized);

    const login = await api()
      .post('/api/auth/login')
      .send({ email: ` ${rawEmail} `, password: 'Password123!' });
    expect(login.status).toBe(200);
  });

  it('rejects a wrong OTP and keeps the OTP usable until it is correct', async () => {
    const email = `${uid('otp')}@example.test`;
    await register(email);
    const otp = (await getOtp(email)) as string;

    const wrong = await verify(email, otp === '000000' ? '111111' : '000000');
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toMatch(/otp/i);

    const correct = await verify(email, otp);
    expect(correct.status).toBe(200);
    expect(await prisma.user.findUnique({ where: { email } })).not.toBeNull();
  });

  it('rejects verification when the OTP or registration payload is missing', async () => {
    const email = `${uid('expired')}@example.test`;

    const missingOtp = await verify(email, '123456');
    expect(missingOtp.status).toBe(400);
    expect(missingOtp.body.message).toMatch(/otp/i);

    await redisClient.set(`verify-email-otp:${email}`, '123456', {
      expiration: { type: 'EX', value: 60 },
    });
    const missingPayload = await verify(email, '123456');
    expect(missingPayload.status).toBe(400);
    expect(missingPayload.body.message).toMatch(/registration data/i);
  });

  it('resends a fresh OTP and invalidates the old one', async () => {
    const email = `${uid('resend')}@example.test`;
    await register(email);
    const oldOtp = (await getOtp(email)) as string;

    const resend = await api()
      .post('/api/auth/resend-otp')
      .send({ email });
    expect(resend.status).toBe(200);

    const newOtp = (await getOtp(email)) as string;
    expect(newOtp).toMatch(/^\d{6}$/);
    expect(newOtp).not.toBe(oldOtp);

    if (oldOtp !== newOtp) {
      const oldAttempt = await verify(email, oldOtp);
      expect(oldAttempt.status).toBe(400);
    }

    const newAttempt = await verify(email, newOtp);
    expect(newAttempt.status).toBe(200);
  });

  it('rejects duplicate verified registration and blocked accounts', async () => {
    const email = `${uid('duplicate')}@example.test`;
    await createUser({ email, isEmailVerified: true, role: Role.USER });

    const duplicate = await register(email);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.message).toMatch(/already verified/i);

    const blockedEmail = `${uid('blocked')}@example.test`;
    await createUser({
      email: blockedEmail,
      isActive: false,
      isEmailVerified: true,
    });
    const blocked = await register(blockedEmail);
    expect(blocked.status).toBe(403);
    expect(blocked.body.message).toMatch(/blocked/i);
  });

  it('logs in verified users and refuses invalid, unverified or blocked users', async () => {
    const email = `${uid('login')}@example.test`;
    const user = await createUser({
      email,
      password: 'Password123!',
      isEmailVerified: true,
      isActive: true,
    });

    const login = await api()
      .post('/api/auth/login')
      .send({ email, password: 'Password123!' });
    expect(login.status).toBe(200);
    expect(cookiesFrom(login)).toContain('accessToken=');

    const wrongPassword = await api()
      .post('/api/auth/login')
      .send({ email, password: 'WrongPassword!' });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.message).toBe('invalid credentials');

    const unknown = await api()
      .post('/api/auth/login')
      .send({ email: 'unknown@example.test', password: 'Password123!' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.message).toBe('invalid credentials');

    await prisma.user.update({
      where: { id: user.id },
      data: { isEmailVerified: false },
    });
    const unverified = await api()
      .post('/api/auth/login')
      .send({ email, password: 'Password123!' });
    expect(unverified.status).toBe(403);

    await prisma.user.update({
      where: { id: user.id },
      data: { isEmailVerified: true, isActive: false },
    });
    const blocked = await api()
      .post('/api/auth/login')
      .send({ email, password: 'Password123!' });
    expect(blocked.status).toBe(403);
  });

  it('enforces JWT validity, account state and role authorization', async () => {
    const student = await createUser({
      role: Role.STUDENT,
      isEmailVerified: true,
    });
    const validToken = makeAccessToken(student);

    expect((await api().get('/api/auth/profile')).status).toBe(401);
    expect(
      (
        await api()
          .get('/api/auth/profile')
          .set('Authorization', 'Bearer malformed-token')
      ).status,
    ).toBe(401);
    expect(
      (
        await api()
          .get('/api/auth/profile')
          .set('Authorization', 'Bearer ' + makeAccessToken(student, { secret: 'wrong-secret-value' }))
      ).status,
    ).toBe(401);
    expect(
      (
        await api()
          .get('/api/auth/profile')
          .set('Authorization', 'Bearer ' + makeAccessToken(student, { expiresIn: '-1s' }))
      ).status,
    ).toBe(401);

    const profile = await api()
      .get('/api/auth/profile')
      .set(bearer(validToken));
    expect(profile.status).toBe(200);

    const roleDenied = await api()
      .get('/api/admin/users')
      .set(bearer(validToken));
    expect(roleDenied.status).toBe(403);

    await prisma.user.update({
      where: { id: student.id },
      data: { isActive: false },
    });
    const inactive = await api()
      .get('/api/auth/profile')
      .set(bearer(validToken));
    expect(inactive.status).toBe(403);

    await prisma.user.update({
      where: { id: student.id },
      data: { isActive: true, isEmailVerified: false },
    });
    const unverified = await api()
      .get('/api/auth/profile')
      .set(bearer(validToken));
    expect(unverified.status).toBe(403);
  });

  it('revokes both cookies on logout and rejects the revoked access token', async () => {
    const email = `${uid('logout')}@example.test`;
    await createUser({
      email,
      password: 'Password123!',
      isEmailVerified: true,
    });

    const login = await api()
      .post('/api/auth/login')
      .send({ email, password: 'Password123!' });
    const cookies = cookiesFrom(login);

    expect(
      (
        await api()
          .get('/api/auth/profile')
          .set('Cookie', cookies)
      ).status,
    ).toBe(200);

    const logout = await api().post('/api/auth/logout').set('Cookie', cookies);
    expect(logout.status).toBe(200);

    expect(
      (
        await api()
          .get('/api/auth/profile')
          .set('Cookie', cookies)
      ).status,
    ).toBe(401);
  });

  it('rate-limits repeated auth attempts for one identity', async () => {
    const email = `${uid('ratelimit')}@example.test`;

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await api()
        .post('/api/auth/login')
        .send({ email, password: 'WrongPassword!' });
      expect(response.status).toBe(401);
    }

    const limited = await api()
      .post('/api/auth/login')
      .send({ email, password: 'WrongPassword!' });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });
});
