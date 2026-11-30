import { NextFunction, Request, Response } from 'express';
import catchAsync from '../utils/catchAsync';
import * as z from 'zod';
import { AppError } from '../utils/AppError';

type ValidationSource = 'body' | 'query' | 'params';

const zodValid = (
  payload: z.ZodObject,
  source: ValidationSource = 'body',
) => {
  return catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    const validPayload = payload.safeParse(req[source]);

    if (!validPayload.success) {
      throw new AppError(
        400,
        validPayload.error.issues[0]?.message ?? 'invalid request data',
      );
    }

    if (source === 'query') {
      // Express 5 exposes req.query via a getter without a setter.
      Object.defineProperty(req, 'query', {
        value: validPayload.data,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } else {
      (req as any)[source] = validPayload.data;
    }

    next();
  });
};

export default zodValid;
