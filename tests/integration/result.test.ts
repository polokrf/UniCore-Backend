import { beforeEach, describe, expect, it } from 'vitest';
import { EnrollmentStatus, SemesterTerm } from '../../generated/prisma/enums';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import {
  createAdmin,
  createCourse,
  createDepartment,
  createEnrollment,
  createOffering,
  createResult,
  createSemester,
  createStudent,
} from '../helpers/factories';

let semesterSequence = 0;

const confirmedEnrollment = async (options: {
  status?: EnrollmentStatus;
  studentStatus?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  activeUser?: boolean;
} = {}) => {
  const department = await createDepartment();
  const student = await createStudent({
    department,
    status: options.studentStatus ?? 'APPROVED',
  });
  if (options.activeUser === false) {
    await prisma.user.update({
      where: { id: student.userId },
      data: { isActive: false },
    });
  }
  const course = await createCourse({ department });
  const sequence = semesterSequence++;
  const semester = await createSemester({
    term: [SemesterTerm.FALL, SemesterTerm.SPRING, SemesterTerm.SUMMER][
      sequence % 3
    ],
    year: 2020 + Math.floor(sequence / 3),
  });
  const offering = await createOffering({ course, semester });
  const enrollment = await createEnrollment({
    student,
    offering,
    status: options.status ?? EnrollmentStatus.CONFIRMED,
  });
  return { department, student, course, semester, offering, enrollment };
};

const createViaApi = (
  token: string,
  enrollmentId: string,
  overrides: Record<string, unknown> = {},
) =>
  api()
    .post('/api/results')
    .set(bearer(token))
    .send({ enrollmentId, marks: 85, ...overrides });

describe('results publishing and access control', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it('creates unpublished and published results and exposes only published results to the student', async () => {
    const { enrollment, student } = await confirmedEnrollment();
    const admin = await createAdmin();
    const adminToken = makeAccessToken(admin);
    const studentToken = makeAccessToken(student.user);

    const unpublished = await createViaApi(adminToken, enrollment.id, {
      published: false,
    });
    expect(unpublished.status).toBe(201);
    expect(unpublished.body.data.published).toBe(false);

    const empty = await api()
      .get('/api/results')
      .set(bearer(studentToken));
    expect(empty.status).toBe(200);
    expect(empty.body.data).toHaveLength(0);

    const published = await createViaApi(adminToken, enrollment.id, {
      published: true,
      marks: 92,
    });
    expect(published.status).toBe(409);

    await prisma.result.delete({ where: { id: unpublished.body.data.id } });
    const createdPublished = await createViaApi(adminToken, enrollment.id, {
      published: true,
      marks: 92,
    });
    expect(createdPublished.status).toBe(201);

    const list = await api()
      .get('/api/results')
      .set(bearer(studentToken));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ marks: 92, published: true });

    const single = await api()
      .get(`/api/results/${createdPublished.body.data.id}`)
      .set(bearer(studentToken));
    expect(single.status).toBe(200);

    const unpublishedAgain = await api()
      .patch(`/api/results/${createdPublished.body.data.id}`)
      .set(bearer(adminToken))
      .send({ published: false });
    expect(unpublishedAgain.status).toBe(200);
    expect(
      (
        await api()
          .get('/api/results')
          .set(bearer(studentToken))
      ).body.data,
    ).toHaveLength(0);
  });

  it('validates marks and rejects duplicate results', async () => {
    const { enrollment } = await confirmedEnrollment();
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    const invalid = await createViaApi(token, enrollment.id, { marks: 101 });
    expect(invalid.status).toBe(400);

    const negative = await createViaApi(token, enrollment.id, { marks: -1 });
    expect(negative.status).toBe(400);

    const created = await createViaApi(token, enrollment.id);
    expect(created.status).toBe(201);

    const duplicate = await createViaApi(token, enrollment.id, { marks: 70 });
    expect(duplicate.status).toBe(409);
  });

  it('refuses publishing for pending, cancelled, unapproved or inactive students', async () => {
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    const pending = await confirmedEnrollment({ status: EnrollmentStatus.PENDING });
    expect((await createViaApi(token, pending.enrollment.id, { published: true })).status).toBe(409);

    const cancelled = await confirmedEnrollment({ status: EnrollmentStatus.CANCELLED });
    expect((await createViaApi(token, cancelled.enrollment.id, { published: true })).status).toBe(409);

    const unapproved = await confirmedEnrollment({ studentStatus: 'PENDING' });
    expect((await createViaApi(token, unapproved.enrollment.id, { published: true })).status).toBe(409);

    const inactive = await confirmedEnrollment({ activeUser: false });
    expect((await createViaApi(token, inactive.enrollment.id, { published: true })).status).toBe(409);
  });

  it('refuses to publish an existing result after the enrollment is cancelled', async () => {
    const { enrollment } = await confirmedEnrollment();
    const admin = await createAdmin();
    const token = makeAccessToken(admin);
    const result = await createResult({ enrollment, published: false });

    await prisma.enrollment.update({
      where: { id: enrollment.id },
      data: { status: EnrollmentStatus.CANCELLED },
    });

    const publish = await api()
      .patch(`/api/results/${result.id}`)
      .set(bearer(token))
      .send({ published: true });
    expect(publish.status).toBe(409);

    const unpublish = await api()
      .patch(`/api/results/${result.id}`)
      .set(bearer(token))
      .send({ published: false });
    expect(unpublish.status).toBe(200);
  });

  it('enforces role authorization and result ownership', async () => {
    const first = await confirmedEnrollment();
    const second = await confirmedEnrollment();
    const admin = await createAdmin();
    const adminToken = makeAccessToken(admin);
    const firstResult = await createResult({
      enrollment: first.enrollment,
      published: true,
    });
    await createResult({
      enrollment: second.enrollment,
      published: true,
    });

    const studentCreate = await createViaApi(
      makeAccessToken(first.student.user),
      first.enrollment.id,
    );
    expect(studentCreate.status).toBe(403);

    const adminList = await api()
      .get('/api/results')
      .set(bearer(adminToken));
    expect(adminList.status).toBe(403);

    const otherStudent = await api()
      .get(`/api/results/${firstResult.id}`)
      .set(bearer(makeAccessToken(second.student.user)));
    expect(otherStudent.status).toBe(404);

    const missing = await api()
      .get('/api/results/00000000-0000-0000-0000-000000000000')
      .set(bearer(makeAccessToken(first.student.user)));
    expect(missing.status).toBe(404);

    const unknownUpdate = await api()
      .patch('/api/results/00000000-0000-0000-0000-000000000000')
      .set(bearer(adminToken))
      .send({ marks: 50 });
    expect(unknownUpdate.status).toBe(404);
  });

  it('rejects unapproved or inactive students from reading their results', async () => {
    const unapproved = await confirmedEnrollment({ studentStatus: 'PENDING' });
    const inactive = await confirmedEnrollment({ activeUser: false });

    expect(
      (
        await api()
          .get('/api/results')
          .set(bearer(makeAccessToken(unapproved.student.user)))
      ).status,
    ).toBe(403);
    expect(
      (
        await api()
          .get('/api/results')
          .set(bearer(makeAccessToken(inactive.student.user)))
      ).status,
    ).toBe(403);
  });
});
