import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { resetDatabase } from '../helpers/db';
import {
  createAdmin,
  createCourse,
  createDepartment,
  createEnrollment,
  createOffering,
  createRoutine,
  createSemester,
  createStudent,
  createTeacher,
} from '../helpers/factories';
const indexingMocks = vi.hoisted(() => ({
  upsertCourseEmbedding: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/modules/chat/chat.indexing', () => ({
  upsertCourseEmbedding: indexingMocks.upsertCourseEmbedding,
  reindexAllCourseOffering: vi.fn().mockResolvedValue(0),
}));

const year = new Date().getFullYear();

const adminToken = async () => {
  const admin = await createAdmin();
  return makeAccessToken(admin);
};

describe('academic administration', () => {
  beforeEach(async () => {
    await resetDatabase();
    indexingMocks.upsertCourseEmbedding.mockClear();
  });

  it('creates, lists, updates and validates semesters', async () => {
    const token = await adminToken();
    const payload = {
      term: 'FALL',
      year,
      startDate: `${year}-01-01`,
      endDate: `${year}-12-31`,
    };

    const created = await api()
      .post('/api/semester/crate')
      .set(bearer(token))
      .send(payload);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      term: 'FALL',
      year,
      enrollmentOpen: false,
    });

    const duplicate = await api()
      .post('/api/semester/crate')
      .set(bearer(token))
      .send(payload);
    expect(duplicate.status).toBe(409);

    const invalid = await api()
      .post('/api/semester/crate')
      .set(bearer(token))
      .send({
        term: 'SPRING',
        year,
        startDate: `${year}-12-31`,
        endDate: `${year}-01-01`,
      });
    expect(invalid.status).toBe(400);

    const openSemester = await api()
      .post('/api/semester/crate')
      .set(bearer(token))
      .send({ ...payload, term: 'SPRING', enrollmentOpen: true });
    expect(openSemester.status).toBe(201);
    expect(openSemester.body.data.enrollmentOpen).toBe(true);

    const updated = await api()
      .patch(`/api/semester/${created.body.data.id}`)
      .set(bearer(token))
      .send({ isActive: true, enrollmentOpen: true });
    expect(updated.status).toBe(200);
    expect(updated.body.data.isCurrent).toBe(true);
    expect(updated.body.data.enrollmentOpen).toBe(true);
    expect(updated.body.data.term).toBe('FALL');
    expect(updated.body.data.year).toBe(year);

    const list = await api()
      .get('/api/semester?search=FALL&page=1&limit=5')
      .set(bearer(token));
    expect(list.status).toBe(200);
    expect(list.body.data.data).toHaveLength(1);
    expect(list.body.data.meta).toMatchObject({ page: 1, limit: 5, total: 1 });
  });

  it('rejects a semester update that collides with another term/year', async () => {
    const token = await adminToken();
    const first = await createSemester({ term: 'FALL', year });
    await createSemester({ term: 'SPRING', year });

    const response = await api()
      .patch(`/api/semester/${first.id}`)
      .set(bearer(token))
      .send({ term: 'SPRING' });

    expect(response.status).toBe(409);
  });

  it('creates, searches and updates courses with admin-only writes', async () => {
    const token = await adminToken();
    const department = await createDepartment();

    const payload = {
      departmentId: department.id,
      code: 'CSE-101',
      title: 'Programming Fundamentals',
      description: 'Introductory programming',
      credit: 3,
    };

    const created = await api()
      .post('/api/course/crate')
      .set(bearer(token))
      .send(payload);
    expect(created.status).toBe(201);
    expect(created.body.data.code).toBe('CSE-101');

    const duplicate = await api()
      .post('/api/course/crate')
      .set(bearer(token))
      .send(payload);
    expect(duplicate.status).toBe(409);

    const invalidCredit = await api()
      .post('/api/course/crate')
      .set(bearer(token))
      .send({ ...payload, code: 'CSE-102', credit: 0 });
    expect(invalidCredit.status).toBe(400);

    const updated = await api()
      .patch(`/api/course/${created.body.data.id}`)
      .set(bearer(token))
      .send({ title: 'Programming I', credit: 4 });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({
      title: 'Programming I',
      credit: 4,
    });

    const search = await api()
      .get('/api/course?search=Programming&page=1&limit=1')
      .set(bearer(token));
    expect(search.status).toBe(200);
    expect(search.body.data.data).toHaveLength(1);
    expect(search.body.data.meta.total).toBe(1);

    const student = await createStudent();
    const denied = await api()
      .post('/api/course/crate')
      .set(bearer(makeAccessToken(student.user)))
      .send({ ...payload, code: 'CSE-103' });
    expect(denied.status).toBe(403);
  });

  it('creates offerings, validates teachers and prevents duplicate sections', async () => {
    const token = await adminToken();
    const department = await createDepartment();
    const course = await createCourse({ department });
    const semester = await createSemester();
    const teacher = await createTeacher({ department });

    const payload = {
      courseId: course.id,
      semesterId: semester.id,
      section: 'A',
      capacity: 30,
      fee: 1500.5,
      teacherId: teacher.id,
    };

    const created = await api()
      .post('/api/course-offering/create')
      .set(bearer(token))
      .send(payload);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      section: 'A',
      capacity: 30,
      teacherId: teacher.id,
    });
    expect(indexingMocks.upsertCourseEmbedding).toHaveBeenCalledOnce();

    const duplicate = await api()
      .post('/api/course-offering/create')
      .set(bearer(token))
      .send(payload);
    expect(duplicate.status).toBe(409);

    const inactiveCourse = await createCourse({ department, isActive: false });
    const inactive = await api()
      .post('/api/course-offering/create')
      .set(bearer(token))
      .send({
        ...payload,
        courseId: inactiveCourse.id,
        section: 'B',
      });
    expect(inactive.status).toBe(409);

    const pendingTeacher = await createTeacher({
      department,
      status: 'PENDING',
    });
    const unapproved = await api()
      .post('/api/course-offering/create')
      .set(bearer(token))
      .send({
        ...payload,
        section: 'C',
        teacherId: pendingTeacher.id,
      });
    expect(unapproved.status).toBe(409);

    const otherDepartment = await createDepartment();
    const foreignTeacher = await createTeacher({ department: otherDepartment });
    const mismatch = await api()
      .post('/api/course-offering/create')
      .set(bearer(token))
      .send({
        ...payload,
        section: 'D',
        teacherId: foreignTeacher.id,
      });
    expect(mismatch.status).toBe(400);
  });

  it('rejects assigning a teacher with an overlapping class', async () => {
    const token = await adminToken();
    const department = await createDepartment();
    const course = await createCourse({ department });
    const semester = await createSemester();
    const teacher = await createTeacher({ department });
    const first = await createOffering({
      course,
      semester,
      teacher,
      section: 'A',
    });
    const second = await createOffering({
      course,
      semester,
      teacher: await createTeacher({ department }),
      section: 'B',
    });
    await createRoutine({
      offering: first,
      day: 'MONDAY',
      startTime: '09:00',
      endTime: '10:00',
      room: 'R-1',
    });
    await createRoutine({
      offering: second,
      day: 'MONDAY',
      startTime: '09:00',
      endTime: '10:00',
      room: 'R-2',
    });

    const conflict = await api()
      .patch(`/api/course-offering/assign-teacher/${second.id}`)
      .set(bearer(token))
      .send({ teacherId: teacher.id });
    expect(conflict.status).toBe(409);
    expect(conflict.body.message).toMatch(/already has a class/i);
  });

  it('prevents shrinking capacity below the active enrollment count', async () => {
    const token = await adminToken();
    const department = await createDepartment();
    const course = await createCourse({ department });
    const semester = await createSemester();
    const offering = await createOffering({
      course,
      semester,
      capacity: 5,
    });

    const first = await createStudent({ department });
    const second = await createStudent({ department });
    await createEnrollment({ student: first, offering });
    await createEnrollment({ student: second, offering });

    const tooSmall = await api()
      .patch(`/api/course-offering/${offering.id}`)
      .set(bearer(token))
      .send({ capacity: 1 });
    expect(tooSmall.status).toBe(409);
    expect(tooSmall.body.message).toMatch(/capacity/i);

    const exact = await api()
      .patch(`/api/course-offering/${offering.id}`)
      .set(bearer(token))
      .send({ capacity: 2 });
    expect(exact.status).toBe(200);
    expect(exact.body.data.capacity).toBe(2);
  });

  it('returns paginated offerings and enforces admin-only offering creation', async () => {
    const token = await adminToken();
    const department = await createDepartment();
    const course = await createCourse({ department });
    const semester = await createSemester();
    await createOffering({ course, semester, section: 'A' });
    await createOffering({ course, semester, section: 'B' });

    const list = await api()
      .get('/api/course-offering?page=1&limit=1')
      .set(bearer(token));
    expect(list.status).toBe(200);
    expect(list.body.data.data).toHaveLength(1);
    expect(list.body.data.meta).toMatchObject({
      page: 1,
      limit: 1,
      total: 2,
      totalPage: 2,
    });

    const student = await createStudent({ department });
    const denied = await api()
      .post('/api/course-offering/create')
      .set(bearer(makeAccessToken(student.user)))
      .send({
        courseId: course.id,
        semesterId: semester.id,
        section: 'C',
        capacity: 10,
        fee: 100,
      });
    expect(denied.status).toBe(403);
  });
});
