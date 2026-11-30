import { NextFunction, Request, Response } from 'express';
import { Role } from '../../generated/prisma/enums';
import catchAsync from '../utils/catchAsync';
import { jwtToken } from '../utils/jwt';
import config from '../config';
import { prisma } from '../lib/prisma';
import { JwtPayload } from 'jsonwebtoken';
import { AppError } from '../utils/AppError';

export interface RequestUser {
  userId: string;
  name: string;
  email: string;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      user?: RequestUser;
    }
  }
}

const auth = (...role: Role[]) => {
  return catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    const cookieToken = req.cookies?.accessToken;
    const token =
      cookieToken ||
      (authHeader?.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : authHeader);

    if (!token) {
      throw new AppError(401, 'forbidden access');
    }

    const verified = jwtToken.verifyToken(token, config.access_secret);
    if (!verified.success) {
      throw new AppError(401, 'forbidden access');
    }

    const claims = verified.data as JwtPayload | undefined;
    // userId is immutable: never resolve the account by mutable token claims.
    if (!claims || typeof claims !== 'object' || typeof claims.userId !== 'string') {
      throw new AppError(401, 'forbidden access');
    }

    if (await jwtToken.isTokenRevoked(token)) {
      throw new AppError(401, 'forbidden access');
    }

    const user = await prisma.user.findUnique({
      where: {
        id: claims.userId,
      },
    });
    // A valid token for a user that no longer exists is unauthenticated.
    if (!user) {
      throw new AppError(401, 'forbidden access');
    }

    if (!user.isActive) {
      throw new AppError(403, 'your account has blocked do not get access');
    }

    if (!user.isEmailVerified) {
      throw new AppError(403, 'forbidden access email not verified');
    }

    if (role.length > 0 && !role.includes(user.role)) {
      throw new AppError(403, 'forbidden access role not match');
    }

    req.user = {
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    };

    next();
  });
};

export default auth;
