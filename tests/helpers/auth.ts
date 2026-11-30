import { randomUUID } from 'node:crypto';
import jwt, { SignOptions } from 'jsonwebtoken';
import config from '../../src/config';
import type { Role } from '../../generated/prisma/enums';

export type TokenUser = {
  id: string;
  name: string;
  email: string;
  role: Role;
};

export const makeAccessToken = (
  user: TokenUser,
  options: { expiresIn?: SignOptions['expiresIn']; secret?: string } = {},
): string =>
  jwt.sign(
    {
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    options.secret ?? config.access_secret,
    {
      expiresIn: options.expiresIn ?? '15m',
      jwtid: randomUUID(),
    },
  );

export const makeRefreshToken = (user: TokenUser): string =>
  jwt.sign(
    {
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    config.refresh_secret,
    {
      expiresIn: '7d',
      jwtid: randomUUID(),
    },
  );

export const bearer = (token: string) => ({
  Authorization: `Bearer ${token}`,
});

export const accessCookie = (token: string) => `accessToken=${token}`;
