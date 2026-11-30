import {
  EnrollmentStatus,
  PaymentAttemptStatus,
  PaymentStatus,
} from '../../../generated/prisma/enums';
import { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { IEnroll } from './enrollment.interface';
import { AppError } from '../../utils/AppError';
import { withEnrollmentCheckoutLock } from '../payment/payment.service';

// Compare calendar days so the semester's start/end dates are inclusive even
// when they are stored as midnight timestamps.
const dayValue = (value: Date) =>
  Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());

const enrollNow = async (payload: IEnroll, userId: string) => {
  const { courseOfferingId } = payload;

  try {
    // One lock per offering, held until commit. Capacity changes in
    // courseOfferingService use the same key, so duplicate checks, the seat
    // count and the create all observe one serialized view of the offering.
    return await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${`unicore:enroll-offer:${courseOfferingId}`}::text))) AS lock`;

      // Re-read all state inside the lock, never trust reads made before it.
      const isUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { isActive: true },
      });

      if (!isUser.isActive) {
        throw new AppError(403, 'this user not active');
      }

      const isStudent = await tx.studentProfile.findUniqueOrThrow({
        where: { userId },
        select: {
          id: true,
          departmentId: true,
          status: true,
          user: { select: { isActive: true } },
        },
      });

      if (!isStudent.user.isActive || isStudent.status !== 'APPROVED') {
        throw new AppError(403, 'is student id not active and not approved');
      }

      const isCourseOffer = await tx.courseOffering.findUniqueOrThrow({
        where: { id: courseOfferingId },
        include: {
          course: { select: { departmentId: true } },
          semester: {
            select: {
              enrollmentOpen: true,
              startDate: true,
              endDate: true,
            },
          },
        },
      });

      if (!isCourseOffer.isActive) {
        throw new AppError(409, 'is course offer is not active');
      }

      if (!isCourseOffer.fee) {
        throw new AppError(409, 'is course offer fee null');
      }

      if (!isCourseOffer.semester.enrollmentOpen) {
        throw new AppError(409, 'enrollment is not open for this semester');
      }

      const today = dayValue(new Date());
      if (
        today < dayValue(isCourseOffer.semester.startDate) ||
        today > dayValue(isCourseOffer.semester.endDate)
      ) {
        throw new AppError(409, 'today is outside the semester enrollment dates');
      }

      if (isStudent.departmentId !== isCourseOffer.course.departmentId) {
        throw new AppError(
          409,
          'student and course must belong to the same department',
        );
      }

      const isEnrollment = await tx.enrollment.findUnique({
        where: {
          studentId_courseOfferingId: {
            studentId: isStudent.id,
            courseOfferingId,
          },
        },
      });

      if (isEnrollment) {
        throw new AppError(409, 'this enrollment already exits');
      }

      const isEnrollCount = await tx.enrollment.count({
        where: {
          courseOfferingId,
          status: { not: EnrollmentStatus.CANCELLED },
        },
      });

      if (
        isCourseOffer.capacity !== null &&
        isEnrollCount >= isCourseOffer.capacity
      ) {
        throw new AppError(409, 'This course offering is full');
      }

      return tx.enrollment.create({
        data: {
          courseOfferingId,
          studentId: isStudent.id,
        },
      });
    });
  } catch (error) {
    // Two enrollments for the same student/offering can race past the
    // pre-check; the unique constraint is the final authority.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new AppError(409, 'this enrollment already exits');
    }
    throw error;
  }
};

const getEnroll = async (userId: string) => {
  const student = await prisma.studentProfile.findUniqueOrThrow({
    where: {
      userId,
    },
  });

  const result = await prisma.enrollment.findMany({
    where: {
      studentId: student.id,
    },
    include: {
      courseOffering: {
        include: {
          course: true,
          semester: true,
          teacher: true,
        },
      },
    },
  });

  return result;
};
// Admin lookup by ENROLLMENT id (not by student id). Include only what an
// admin needs: the student's public identity and the linked offering details.
const getSingleEnrollment = async (id: string) => {
  const result = await prisma.enrollment.findUniqueOrThrow({
    where: { id },
    include: {
      student: {
        select: {
          id: true,
          studentId: true,
          departmentId: true,
          user: {
            select: { name: true, email: true, image: true },
          },
        },
      },
      courseOffering: {
        include: {
          course: true,
          semester: true,
          teacher: {
            select: {
              id: true,
              employeeId: true,
              designation: true,
              user: { select: { name: true, email: true } },
            },
          },
        },
      },
    },
  });

  return result;
};

const cancelEnroll = async (id: string, userId: string) => {
  const student = await prisma.studentProfile.findUniqueOrThrow({
    where: {
      userId,
    },
  });

  const enrollment = await prisma.enrollment.findUniqueOrThrow({
    where: {
      id,
    },
  });

  if (enrollment.studentId !== student.id) {
    throw new AppError(403, 'You cannot cancel this enrollment');
  }

  if (enrollment.status === EnrollmentStatus.CANCELLED) {
    throw new AppError(409, 'This enrollment is already cancelled');
  }
  if (enrollment.status === EnrollmentStatus.CONFIRMED) {
    throw new AppError(409, 'This enrollment is already CONFIRMED');
  }

  // H3 (concurrent cancellation vs settlement): cancellation, active-attempt
  // release and the aggregate Payment claim commit together. The same session
  // lock used by checkout/its Create call prevents cancellation from landing
  // between the checkout commit and the gateway request. Conditional updates
  // keep PAID/REFUNDED payments and CONFIRMED/CANCELLED enrollments untouched.
  return withEnrollmentCheckoutLock(id, () =>
    prisma.$transaction(async (tx) => {
      const currentPayment = await tx.payment.findUnique({
        where: { enrollmentId: id },
      });
      if (
        currentPayment?.status === PaymentStatus.PAID ||
        currentPayment?.status === PaymentStatus.REFUNDED
      ) {
        throw new AppError(409, 'This enrollment can no longer be cancelled');
      }

      const cancelled = await tx.enrollment.updateMany({
        where: {
          id,
          status: {
            notIn: [EnrollmentStatus.CONFIRMED, EnrollmentStatus.CANCELLED],
          },
        },
        data: { status: EnrollmentStatus.CANCELLED },
      });

      if (cancelled.count !== 1) {
        throw new AppError(409, 'This enrollment can no longer be cancelled');
      }

      // Release the single-active-slot without deleting history or clearing any
      // gateway identifiers from earlier attempts.
      await tx.paymentAttempt.updateMany({
        where: {
          enrollmentId: id,
          activeEnrollmentId: id,
          status: {
            in: [
              PaymentAttemptStatus.CREATED,
              PaymentAttemptStatus.ACTIVE,
              PaymentAttemptStatus.CREATE_AMBIGUOUS,
              PaymentAttemptStatus.EXECUTE_AMBIGUOUS,
            ],
          },
        },
        data: {
          activeEnrollmentId: null,
          status: PaymentAttemptStatus.ABANDONED,
        },
      });

      await tx.payment.updateMany({
        where: {
          enrollmentId: id,
          status: { notIn: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
        },
        data: { status: PaymentStatus.CANCELLED },
      });

      return tx.enrollment.findUniqueOrThrow({ where: { id } });
    }),
  );
};

export const enrollmentService = {
  enrollNow,
  getEnroll,
  cancelEnroll,
  getSingleEnrollment,
};
