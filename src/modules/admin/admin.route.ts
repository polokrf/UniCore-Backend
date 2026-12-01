import express from 'express';
import { adminController } from './admin.controller';
import auth from '../../middleWear/auth';
import { Role } from '../../../generated/prisma/enums';
import zodValid from '../../middleWear/zodValid';
import {
  adminEnrollmentsQuerySchema,
  adminResultsQuerySchema,
  adminStudentsQuerySchema,
  adminTeachersQuerySchema,
  adminUsersQuerySchema,
  reconcilePaymentAttemptSchema,
  updateStudentStatusSchema,
  updateTeacherStatusSchema,
} from './admin.zodValid';


const router = express.Router();

router.get(
  '/users',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(adminUsersQuerySchema, 'query'),
  adminController.getAllUsers,
);

router.get(
  '/teachers',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(adminTeachersQuerySchema, 'query'),
  adminController.getAllTeacher,
);

router.get(
  '/teachers/:id',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  adminController.getSingleTeacher,
);

router.get(
  '/students',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(adminStudentsQuerySchema, 'query'),
  adminController.getAllStudent,
);

router.get(
  '/enrollments',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(adminEnrollmentsQuerySchema, 'query'),
  adminController.getAllEnrolment,
);

router.get(
  '/results',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(adminResultsQuerySchema, 'query'),
  adminController.getAllResult,
);

router.get(
  '/stats',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  adminController.getDashboardStats,
);

router.patch(
  '/teachers/:id',

  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(updateTeacherStatusSchema),
  adminController.updateTeacherStatus,
);

router.patch(
  '/students/:id',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(updateStudentStatusSchema),
  adminController.updateStudentStatus,
);

router.post(
  '/payment-attempts/reconcile',
  auth(Role.ADMIN, Role.SUPER_ADMIN),
  zodValid(reconcilePaymentAttemptSchema),
  adminController.reconcilePaymentAttempt,
);

export const adminRouter = router;
