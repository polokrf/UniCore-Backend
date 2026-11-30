import { beforeEach, describe, expect, it } from 'vitest';
import {
  EnrollmentStatus,
  PaymentAttemptStatus,
  PaymentStatus,
} from '../../generated/prisma/enums';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import {
  createAdmin,
  createAttempt,
  createCourse,
  createDepartment,
  createEnrollment,
  createOffering,
  createPayment,
  createSemester,
  createStudent,
} from '../helpers/factories';

const enroll = (token: string, courseOfferingId: string) =>
  api()
    .post('/api/enrolment/enroll-now')
    .set(bearer(token))
    .send({ courseOfferingId });

describe('enrollment lifecycle and capacity', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it('creates a pending enrollment, lists it, and cancels it', async () => {
    const department = await createDepartment();
    const student = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });
    const token = makeAccessToken(student.user);

    const response = await enroll(token, offering.id);
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({
      courseOfferingId: offering.id,
      studentId: student.id,
      status: EnrollmentStatus.PENDING,
    });

    const mine = await api()
      .get('/api/enrolment')
      .set(bearer(token));
    expect(mine.status).toBe(200);
    expect(mine.body.data).toHaveLength(1);

    const cancelled = await api()
      .patch(`/api/enrolment/cancel/${response.body.data.id}`)
      .set(bearer(token));
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe(EnrollmentStatus.CANCELLED);

    const again = await api()
      .patch(`/api/enrolment/cancel/${response.body.data.id}`)
      .set(bearer(token));
    expect(again.status).toBe(409);
  });

  it('rejects duplicate enrollments', async () => {
    const department = await createDepartment();
    const student = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });
    await createEnrollment({ student, offering });
    const token = makeAccessToken(student.user);

    const response = await enroll(token, offering.id);
    expect(response.status).toBe(409);
    expect(response.body.message).toMatch(/already exits/i);
  });

  it('rejects unapproved and inactive students', async () => {
    const department = await createDepartment();
    const pendingStudent = await createStudent({
      department,
      status: 'PENDING',
    });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });

    const pending = await enroll(makeAccessToken(pendingStudent.user), offering.id);
    expect(pending.status).toBe(403);

    const inactiveStudent = await createStudent({ department });
    await prisma.user.update({
      where: { id: inactiveStudent.userId },
      data: { isActive: false },
    });
    const inactive = await enroll(
      makeAccessToken(inactiveStudent.user),
      offering.id,
    );
    expect(inactive.status).toBe(403);
  });

  it('validates offering state, fee, semester window and department', async () => {
    const department = await createDepartment();
    const otherDepartment = await createDepartment();
    const student = await createStudent({ department });
    const token = makeAccessToken(student.user);
    const semester = await createSemester();

    const inactiveOffering = await createOffering({
      course: await createCourse({ department }),
      semester,
      isActive: false,
    });
    expect((await enroll(token, inactiveOffering.id)).status).toBe(409);

    const noFee = await createOffering({
      course: await createCourse({ department }),
      semester,
      fee: null,
    });
    expect((await enroll(token, noFee.id)).status).toBe(409);

    const closedSemester = await createSemester({
      term: 'SPRING',
      enrollmentOpen: false,
    });
    const closed = await createOffering({
      course: await createCourse({ department }),
      semester: closedSemester,
    });
    expect((await enroll(token, closed.id)).status).toBe(409);

    const futureSemester = await createSemester({
      term: 'SUMMER',
      startDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
      endDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
    });
    const future = await createOffering({
      course: await createCourse({ department }),
      semester: futureSemester,
    });
    expect((await enroll(token, future.id)).status).toBe(409);

    const foreignCourse = await createCourse({ department: otherDepartment });
    const foreign = await createOffering({
      course: foreignCourse,
      semester,
      section: 'B',
    });
    expect((await enroll(token, foreign.id)).status).toBe(409);
  });

  it('enforces capacity while ignoring cancelled enrollments', async () => {
    const department = await createDepartment();
    const first = await createStudent({ department });
    const second = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({
      course,
      semester,
      capacity: 1,
    });
    await createEnrollment({ student: first, offering });

    const full = await enroll(makeAccessToken(second.user), offering.id);
    expect(full.status).toBe(409);
    expect(full.body.message).toMatch(/full/i);

    await prisma.enrollment.updateMany({
      where: { courseOfferingId: offering.id },
      data: { status: EnrollmentStatus.CANCELLED },
    });
    const afterCancel = await enroll(makeAccessToken(second.user), offering.id);
    expect(afterCancel.status).toBe(201);
  });

  it('serializes concurrent enrollments for the last seat', async () => {
    const department = await createDepartment();
    const first = await createStudent({ department });
    const second = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({
      course,
      semester,
      capacity: 1,
    });

    const [a, b] = await Promise.all([
      enroll(makeAccessToken(first.user), offering.id),
      enroll(makeAccessToken(second.user), offering.id),
    ]);

    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(
      await prisma.enrollment.count({
        where: {
          courseOfferingId: offering.id,
          status: { not: EnrollmentStatus.CANCELLED },
        },
      }),
    ).toBe(1);
  });

  it('prevents cancelling another student\'s enrollment and confirmed enrollments', async () => {
    const department = await createDepartment();
    const owner = await createStudent({ department });
    const other = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });
    const enrollment = await createEnrollment({
      student: owner,
      offering,
      status: EnrollmentStatus.PENDING,
    });

    const denied = await api()
      .patch(`/api/enrolment/cancel/${enrollment.id}`)
      .set(bearer(makeAccessToken(other.user)));
    expect(denied.status).toBe(403);

    const confirmed = await createEnrollment({
      student: other,
      offering: await createOffering({
        course,
        semester,
        section: 'B',
      }),
      status: EnrollmentStatus.CONFIRMED,
    });
    const cannotCancel = await api()
      .patch(`/api/enrolment/cancel/${confirmed.id}`)
      .set(bearer(makeAccessToken(other.user)));
    expect(cannotCancel.status).toBe(409);
  });

  it('releases active payment attempts and cancels unpaid payment on cancellation', async () => {
    const department = await createDepartment();
    const student = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });
    const enrollment = await createEnrollment({ student, offering });
    const payment = await createPayment({
      enrollment,
      status: PaymentStatus.PENDING,
    });
    const attempt = await createAttempt({
      enrollment,
      payment,
      status: PaymentAttemptStatus.ACTIVE,
    });

    const response = await api()
      .patch(`/api/enrolment/cancel/${enrollment.id}`)
      .set(bearer(makeAccessToken(student.user)));
    expect(response.status).toBe(200);

    const freshPayment = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
    const freshAttempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: attempt.id },
    });
    expect(freshPayment.status).toBe(PaymentStatus.CANCELLED);
    expect(freshAttempt.status).toBe(PaymentAttemptStatus.ABANDONED);
    expect(freshAttempt.activeEnrollmentId).toBeNull();
  });

  it('refuses to cancel a paid enrollment', async () => {
    const department = await createDepartment();
    const student = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });
    const enrollment = await createEnrollment({ student, offering });
    await createPayment({
      enrollment,
      status: PaymentStatus.PAID,
    });

    const response = await api()
      .patch(`/api/enrolment/cancel/${enrollment.id}`)
      .set(bearer(makeAccessToken(student.user)));
    expect(response.status).toBe(409);

    const fresh = await prisma.enrollment.findUniqueOrThrow({
      where: { id: enrollment.id },
    });
    expect(fresh.status).toBe(EnrollmentStatus.PENDING);
  });

  it('allows admins to fetch one enrollment but not students', async () => {
    const department = await createDepartment();
    const student = await createStudent({ department });
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({ course, semester });
    const enrollment = await createEnrollment({ student, offering });
    const admin = await createAdmin();

    const asAdmin = await api()
      .get(`/api/enrolment/${enrollment.id}`)
      .set(bearer(makeAccessToken(admin)));
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.data.id).toBe(enrollment.id);

    const asStudent = await api()
      .get(`/api/enrolment/${enrollment.id}`)
      .set(bearer(makeAccessToken(student.user)));
    expect(asStudent.status).toBe(403);
  });
});
