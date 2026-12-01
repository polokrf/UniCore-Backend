import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { RequestUser } from '../../middleWear/auth';
import { IResult, IResultUpdate } from './result.interface';
import { AppError } from '../../utils/AppError';
import { withEnrollmentCheckoutLock } from '../payment/payment.service';
import { withGrade } from './result.grade';

// Publishing is only legal for a paid enrollment whose student is still
// approved and active. Re-read everything inside the caller's transaction and
// share the checkout/cancellation lock so a cancellation cannot settle after
// this check but before the publish commits.
const assertPublishable = async (
  tx: Prisma.TransactionClient,
  enrollmentId: string,
) => {
  const enrollment = await tx.enrollment.findUnique({
    where: { id: enrollmentId },
    select: {
      status: true,
      student: {
        select: {
          status: true,
          user: { select: { isActive: true } },
        },
      },
    },
  });

  if (
    !enrollment ||
    enrollment.status !== 'CONFIRMED' ||
    enrollment.student.status !== 'APPROVED' ||
    !enrollment.student.user.isActive
  ) {
    throw new AppError(
      409,
      'result can only be published for a confirmed enrollment of an approved, active student',
    );
  }
};

const createResult = async (payload: IResult) => {
  const { enrollmentId, marks, published } = payload;

  const run = () =>
    prisma.$transaction(async tx => {
      const isEnrolment = await tx.enrollment.findUniqueOrThrow({
        where: {
          id: enrollmentId,
        },
      });

      if (isEnrolment.status !== 'CONFIRMED') {
        throw new AppError(409, 'plz course enrol first');
      }

      const isResult = await tx.result.findUnique({
        where: {
          enrollmentId,
        },
      });

      if (isResult) {
        throw new AppError(409, 'this result already exits');
      }

      if (published === true) {
        await assertPublishable(tx, enrollmentId);
      }

      return withGrade(
        await tx.result.create({
          data: {
            enrollmentId,
            marks,
            ...(published !== undefined && { published }),
          },
        }),
      );
    });

  return published === true
    ? await withEnrollmentCheckoutLock(enrollmentId, run)
    : await run();
};

const getResult = async (userId: string) => {
  const isStudent = await prisma.studentProfile.findUniqueOrThrow({
    where: {
      userId: userId,
    },
    include: {
      user: {
        select: {
          isActive: true,
        },
      },
    },
  });

  if (!isStudent.user.isActive || isStudent.status !== 'APPROVED') {
    throw new AppError(403, 'this student inActive or not approve');
  }

  const results = await prisma.result.findMany({
    where: {
      published: true,
      enrollment: {
        studentId: isStudent.id,
      },
    },
  });

  return results.map(withGrade);
};

const getSingleResult = async (id: string, user: RequestUser) => {
  const isStudent = await prisma.studentProfile.findUniqueOrThrow({
    where: {
      userId: user.userId,
    },
    include: {
      user: {
        select: {
          isActive: true,
        },
      },
    },
  });

  if (!isStudent.user.isActive || isStudent.status !== 'APPROVED') {
    throw new AppError(403, 'this student inActive or not approve');
  }

  const result = await prisma.result.findFirstOrThrow({
    where: {
      id,
      published: true,
      enrollment: {
        studentId: isStudent.id,
      },
    },
  });

  return withGrade(result);
};

// admin: correct marks, or publish / unpublish. An unpublished result
// disappears from the student's own results. Unknown id -> 404 (Prisma P2025).
const updateResult = async (id: string, payload: IResultUpdate) => {
  const { marks, published } = payload;
  const existing = await prisma.result.findUniqueOrThrow({ where: { id } });

  const run = () =>
    prisma.$transaction(async tx => {
      // Re-read the row in the transaction so unpublish/correction and a
      // concurrent cancellation are evaluated against current state.
      const current = await tx.result.findUniqueOrThrow({ where: { id } });

      if (published === true) {
        await assertPublishable(tx, current.enrollmentId);
      }

      return withGrade(
        await tx.result.update({
          where: { id },
          data: {
            ...(marks !== undefined && { marks }),
            ...(published !== undefined && { published }),
          },
        }),
      );
    });

  return published === true
    ? await withEnrollmentCheckoutLock(existing.enrollmentId, run)
    : await run();
};

export const resultService = {
  createResult,
  updateResult,
  getResult,
  getSingleResult,
};
