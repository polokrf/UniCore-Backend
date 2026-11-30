import express, { NextFunction, Request, Response } from 'express'
import cors from 'cors'
import cookieParser from 'cookie-parser';
import config from './config';
import { AppError } from './utils/AppError';
import { globalError } from './middleWear/globalError';
import { notFound } from './middleWear/notFound';
import { authRouter } from './modules/auth/auth.route';
import { userRouter } from './modules/user/user.route';
import { departmentRouter } from './modules/department/department.route';
import { teacherRouter } from './modules/teacher/teacher.route';
import { studentRouter } from './modules/student/student.route';
import { CourseRouter } from './modules/course/course.route';
import { semesterRouter } from './modules/semester/semester.route';
import { courseOfferingRouter } from './modules/courseOffering/courseOffering.route';
import { enrollmentRouter } from './modules/enrollment/enrollment.route';
import response from './utils/clientResponse';
import { getGrantToken } from './lib/bkash';
import { paymentRouter } from './modules/payment/payment.route';
import { routineRouter } from './modules/classRoutin/routine.route';
import { resultRouter } from './modules/result/result.route';
import { adminRouter } from './modules/admin/admin.route';
import { chatRoutes } from './modules/chat/chat.route';
import { prisma } from './lib/prisma';
import redisClient from './lib/redis';

const app = express()

app.set('trust proxy', config.trust_proxy)

const allowedOrigin = (() => {
  if (!config.app_url) return undefined;
  try {
    return new URL(config.app_url).origin;
  } catch {
    return undefined;
  }
})();

app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  );
  if (config.mode === 'production') {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
  }
  next();
});

// middle wear: exact-origin allowlist. Requests without an Origin header
// (server-to-server / same-origin) are allowed without credentials.
app.use(
  cors((req, cb) => {
    const origin = req.headers.origin;

    if (!origin) {
      return cb(null, { origin: false, credentials: false });
    }

    if (typeof origin === 'string' && origin === allowedOrigin) {
      return cb(null, { origin: true, credentials: true });
    }

    return cb(new AppError(403, 'origin not allowed'));
  }),
);

app.use(express.json(),);
app.use(express.urlencoded({ extended: true }))

app.use(cookieParser())

app.get('/', (req:Request, res:Response) => {
    res.json({
        message:'server is run '
    })
})

const HEALTH_TIMEOUT_MS = 2_000;

const withHealthTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('health check timeout')), ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};

// Liveness: the process is up and serving requests. No dependencies are
// touched, so an orchestrator never restarts a healthy process because a
// downstream service is briefly unavailable.
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok' });
});

// Readiness: only report ready when both stateful dependencies answer within
// a bounded time. The payload deliberately exposes no connection details.
app.get('/health/ready', async (_req: Request, res: Response) => {
  const [database, redis] = await Promise.allSettled([
    withHealthTimeout(prisma.$queryRaw`SELECT 1`, HEALTH_TIMEOUT_MS),
    withHealthTimeout(redisClient.ping(), HEALTH_TIMEOUT_MS),
  ]);

  const checks = {
    database: database.status === 'fulfilled',
    redis: redis.status === 'fulfilled',
  };
  const ready = checks.database && checks.redis;

  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not ready',
    checks,
  });
});


// app.get('/test', async (req: Request, res: Response, next: NextFunction) => {
//   const getBGrantToken = await getGrantToken();

//    response(
//     res,
//        {
//            status: 201,
//            success: true,
//            message:"success"
//    }
//   );

//   console.log(getBGrantToken);
// });


//  router 
app.use('/api/auth', authRouter)
app.use('/api/user', userRouter)
app.use('/api/department', departmentRouter)
app.use('/api/teacher-profile', teacherRouter)
app.use('/api/student-profile', studentRouter)
app.use('/api/course', CourseRouter)
app.use('/api/semester', semesterRouter)
app.use('/api/course-offering', courseOfferingRouter)
app.use('/api/enrolment',enrollmentRouter)
app.use('/api/payment', paymentRouter)
app.use('/api/class-routine', routineRouter)
app.use('/api/results', resultRouter)
app.use('/api/admin',adminRouter)
app.use('/api/chat',chatRoutes)

// global error handler 
app.use(globalError)
app.use(notFound)


export default app