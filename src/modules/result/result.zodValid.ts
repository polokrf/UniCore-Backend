import z from 'zod';

const marks = z
  .number('give number value')
  .int('give whole number value')
  .min(0, 'marks must be at least 0')
  .max(100, 'marks must be at most 100');
export const createResult = z.object({
  enrollmentId: z.string('give string id'),
  marks,
  published: z.boolean('published must be true or false').optional(),
});

// correct a result or publish / unpublish it; at least one field is required
export const updateResult = z
  .object({
    marks: marks.optional(),
    published: z.boolean('published must be true or false').optional(),
  })
  .refine(data => Object.values(data).some(v => v !== undefined), {
    message: 'send at least one field to update',
  });
