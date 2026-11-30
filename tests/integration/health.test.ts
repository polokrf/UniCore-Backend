import { beforeEach, describe, expect, it } from 'vitest';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import { createAdmin, createUser } from '../helpers/factories';

describe('health checks and admin user status', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it('reports liveness without touching dependencies', async () => {
    const response = await api().get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('reports readiness when the database and redis answer', async () => {
    const response = await api().get('/health/ready');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ready');
    expect(response.body.checks).toEqual({ database: true, redis: true });
  });

  it('updates user status without ever returning the password hash', async () => {
    const admin = await createAdmin();
    const target = await createUser({ isActive: true });

    const response = await api()
      .patch(`/api/user/update-status/${target.id}`)
      .set(bearer(makeAccessToken(admin)))
      .send({ status: 'Blocked' });

    expect(response.status).toBe(200);
    expect(response.body.data.isActive).toBe(false);
    expect(response.body.data).not.toHaveProperty('password');

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: target.id },
    });
    expect(stored.isActive).toBe(false);
    expect(stored.password).toBeTruthy();

    const repeated = await api()
      .patch(`/api/user/update-status/${target.id}`)
      .set(bearer(makeAccessToken(admin)))
      .send({ status: 'Blocked' });
    expect(repeated.status).toBe(409);

    const invalid = await api()
      .patch(`/api/user/update-status/${target.id}`)
      .set(bearer(makeAccessToken(admin)))
      .send({ status: 'Unknown' });
    expect(invalid.status).toBe(400);
  });
});
