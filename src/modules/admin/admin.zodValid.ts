import z from 'zod';

export const updateTeacherStatusSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'SUSPENDED']),
});

// Student applications have the same admin decisions, but keep a separate
// schema so the student route cannot silently break if teacher rules change.
export const updateStudentStatusSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'SUSPENDED']),
});

export const reconcilePaymentAttemptSchema = z.object({
  attemptId: z.string().uuid('Valid attemptId is required'),
  paymentID: z.string('Valid paymentID is required').trim().min(1),
});

const paginationQuery = {
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
};

// Query strings are always strings; coerce explicitly to avoid `false`
// becoming true when using z.coerce.boolean().
const booleanQuery = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true');

export const adminUsersQuerySchema = z.object({
  ...paginationQuery,
  role: z
    .enum(['SUPER_ADMIN', 'ADMIN', 'TEACHER', 'STUDENT', 'USER'])
    .optional(),
  isActive: z.enum(['ACTIVE', 'BLOCKED']).optional(),
  sortBy: z.enum(['createdAt', 'name', 'email', 'role']).default('createdAt'),
});

export const adminTeachersQuerySchema = z.object({
  ...paginationQuery,
  status: z
    .enum(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'])
    .optional(),
  isActive: booleanQuery.optional(),
  sortBy: z
    .enum(['createdAt', 'employeeId', 'designation'])
    .default('createdAt'),
});

export const adminStudentsQuerySchema = z.object({
  ...paginationQuery,
  status: z
    .enum(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'])
    .optional(),
  batch: z.coerce.number().int().positive().optional(),
  semester: z.coerce.number().int().positive().optional(),
  isActive: booleanQuery.optional(),
  sortBy: z
    .enum(['createdAt', 'batch', 'semester', 'studentId'])
    .default('createdAt'),
});

export const adminEnrollmentsQuerySchema = z.object({
  ...paginationQuery,
  status: z.enum(['PENDING', 'CONFIRMED', 'CANCELLED']).optional(),
  sortBy: z.enum(['createdAt', 'status']).default('createdAt'),
});

export const adminResultsQuerySchema = z.object({
  ...paginationQuery,
  published: z.enum(['Active', 'InActive']).optional(),
  sortBy: z.enum(['createdAt', 'marks']).default('createdAt'),
});
