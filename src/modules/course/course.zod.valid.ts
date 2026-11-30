import z from 'zod'

const credit = z
  .number('give  a number value')
  .positive('credit must be a positive number');

export const crateCourse = z.object({
  departmentId: z.string('give string value'),
  code: z.string('give string value'),
  title: z.string('give string value'),
  description: z.string('give string value'),
  credit,
});
export const updateCourse = z.object({
  code: z.string('give string value').optional(),
  title: z.string('give string value').optional(),
  description: z.string('give string value').optional(),
  credit: credit.optional(),
});