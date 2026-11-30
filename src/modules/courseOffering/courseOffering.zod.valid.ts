import z from 'zod';

// one definition of a valid teacherId, used by create AND assign
const teacherIdField = z
  .string('give a string value')
  .trim()
  .min(1, 'teacherId is required');

// capacity is an Int column; an unlimited offering uses null and is not set
// through this API.
const capacityField = z
  .number('capacity must be a number')
  .int('capacity must be a whole number')
  .positive('capacity must be greater than 0');

// fee maps to Decimal(10, 2): at most 8 integer digits and 2 decimal places.
const feeField = z
  .number('fee must be a number')
  .positive('fee must be greater than 0')
  .max(99_999_999.99, 'fee is too large')
  .refine(
    value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6,
    'fee must have at most 2 decimal places',
  );

export const createOffering = z.object({
  courseId: z.string('plz provide a string value'),
  semesterId: z.string('plz provide a string value'),
  section: z.string('plz provide a string value'),
  capacity: capacityField,
  fee: feeField,
  // optional: assign the teacher in the same step (validated like assign-teacher)
  teacherId: teacherIdField.optional(),
});

export const updateOffer = z.object({
  section: z.string(' give string').optional(),
  capacity: capacityField.optional(),
  fee: feeField.optional(),
  isActive: z.boolean().optional(),
});

export const assignTeacher = z.object({
  teacherId: teacherIdField,
});

// zodValid only parses req.body, so list endpoints parse req.query explicitly.
export const listOfferings = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});
