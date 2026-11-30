import { prisma } from '../../src/lib/prisma';

const TABLES = [
  'payment_attempts',
  'payments',
  'results',
  'class_routines',
  'enrollments',
  'course_offerings',
  'courses',
  'semesters',
  'student_profiles',
  'teacher_profiles',
  'departments',
  'unicore_embedding',
  'user',
];

export const resetDatabase = async (): Promise<void> => {
  const tableList = TABLES.map(table => `"${table}"`).join(', ');
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`,
  );
};

export const disconnectDatabase = async (): Promise<void> => {
  await prisma.$disconnect();
};

export { prisma };
