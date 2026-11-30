import { beforeEach, describe, expect, it } from 'vitest';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import {
  createAdmin,
  createCourse,
  createDepartment,
  createOffering,
  createRoutine,
  createSemester,
  createStudent,
  createTeacher,
} from '../helpers/factories';

const routinePayload = (offeringId: string, overrides: Record<string, unknown> = {}) => ({
  courseOfferingId: offeringId,
  day: 'MONDAY',
  startTime: '09:00',
  endTime: '10:00',
  room: 'R-101',
  ...overrides,
});

const createRoutineViaApi = (
  token: string,
  offeringId: string,
  overrides: Record<string, unknown> = {},
) =>
  api()
    .post('/api/class-routine')
    .set(bearer(token))
    .send(routinePayload(offeringId, overrides));

describe('class routines and conflict detection', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it('creates a routine for an active offering with an approved teacher', async () => {
    const department = await createDepartment();
    const teacher = await createTeacher({ department });
    const semester = await createSemester();
    const offering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher,
    });
    const admin = await createAdmin();

    const response = await createRoutineViaApi(
      makeAccessToken(admin),
      offering.id,
    );
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({
      courseOfferingId: offering.id,
      day: 'MONDAY',
      startTime: '09:00',
      endTime: '10:00',
      room: 'R-101',
      isActive: true,
    });
  });

  it('validates offering state, teacher assignment and teacher approval', async () => {
    const department = await createDepartment();
    const semester = await createSemester();
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    const noTeacher = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher: null,
    });
    expect((await createRoutineViaApi(token, noTeacher.id)).status).toBe(409);

    const inactive = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher: await createTeacher({ department }),
      isActive: false,
    });
    expect((await createRoutineViaApi(token, inactive.id)).status).toBe(409);

    const pendingTeacher = await createTeacher({
      department,
      status: 'PENDING',
    });
    const pending = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher: pendingTeacher,
    });
    expect((await createRoutineViaApi(token, pending.id)).status).toBe(409);
  });

  it('rejects room conflicts, teacher conflicts and duplicate slots', async () => {
    const department = await createDepartment();
    const semester = await createSemester();
    const teacherA = await createTeacher({ department });
    const teacherB = await createTeacher({ department });
    const courseA = await createCourse({ department });
    const courseB = await createCourse({ department });
    const offeringA = await createOffering({
      course: courseA,
      semester,
      teacher: teacherA,
      section: 'A',
    });
    const offeringB = await createOffering({
      course: courseB,
      semester,
      teacher: teacherB,
      section: 'A',
    });
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    expect((await createRoutineViaApi(token, offeringA.id)).status).toBe(201);

    const duplicate = await createRoutineViaApi(token, offeringA.id);
    expect(duplicate.status).toBe(409);

    const roomConflict = await createRoutineViaApi(token, offeringB.id, {
      startTime: '09:30',
      endTime: '10:30',
    });
    expect(roomConflict.status).toBe(409);
    expect(roomConflict.body.message).toMatch(/room/i);

    const teacherOffering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher: teacherA,
      section: 'B',
    });
    const teacherConflict = await createRoutineViaApi(token, teacherOffering.id, {
      room: 'R-202',
      startTime: '09:30',
      endTime: '10:30',
    });
    expect(teacherConflict.status).toBe(409);
    expect(teacherConflict.body.message).toMatch(/teacher/i);

    const touching = await createRoutineViaApi(token, teacherOffering.id, {
      room: 'R-203',
      startTime: '10:00',
      endTime: '11:00',
    });
    expect(touching.status).toBe(201);
  });

  it('validates and updates routine times and conflicts', async () => {
    const department = await createDepartment();
    const semester = await createSemester();
    const teacher = await createTeacher({ department });
    const offering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher,
    });
    const otherOffering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher: await createTeacher({ department }),
      section: 'B',
    });
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    const invalid = await createRoutineViaApi(token, offering.id, {
      startTime: '10:00',
      endTime: '09:00',
    });
    expect(invalid.status).toBe(400);

    const created = await createRoutineViaApi(token, offering.id);
    expect(created.status).toBe(201);
    const other = await createRoutineViaApi(token, otherOffering.id, {
      room: 'R-102',
    });
    expect(other.status).toBe(201);

    const invalidUpdate = await api()
      .patch(`/api/class-routine/${created.body.data.id}`)
      .set(bearer(token))
      .send({ startTime: '11:00', endTime: '10:00' });
    expect(invalidUpdate.status).toBe(400);

    const conflict = await api()
      .patch(`/api/class-routine/${created.body.data.id}`)
      .set(bearer(token))
      .send({ room: 'R-102' });
    expect(conflict.status).toBe(409);

    const updated = await api()
      .patch(`/api/class-routine/${created.body.data.id}`)
      .set(bearer(token))
      .send({ day: 'TUESDAY', room: 'R-303' });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({
      day: 'TUESDAY',
      room: 'R-303',
    });
  });

  it('soft-deletes routines and allows reusing the freed room', async () => {
    const department = await createDepartment();
    const semester = await createSemester();
    const teacher = await createTeacher({ department });
    const offering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher,
    });
    const otherOffering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher: await createTeacher({ department }),
      section: 'B',
    });
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    const created = await createRoutineViaApi(token, offering.id);
    const deleted = await api()
      .delete(`/api/class-routine/${created.body.data.id}`)
      .set(bearer(token));
    expect(deleted.status).toBe(200);

    const row = await prisma.classRoutine.findUniqueOrThrow({
      where: { id: created.body.data.id },
    });
    expect(row.isActive).toBe(false);

    const again = await api()
      .delete(`/api/class-routine/${created.body.data.id}`)
      .set(bearer(token));
    expect(again.status).toBe(409);

    const missing = await api()
      .delete('/api/class-routine/00000000-0000-0000-0000-000000000000')
      .set(bearer(token));
    expect(missing.status).toBe(404);

    const reuse = await createRoutineViaApi(token, otherOffering.id);
    expect(reuse.status).toBe(201);
  });

  it('scopes routines by role and hides teacher email from non-admins', async () => {
    const departmentA = await createDepartment();
    const departmentB = await createDepartment();
    const teacherA = await createTeacher({ department: departmentA });
    const teacherB = await createTeacher({ department: departmentB });
    const semester = await createSemester();
    const offeringA = await createOffering({
      course: await createCourse({ department: departmentA }),
      semester,
      teacher: teacherA,
      section: 'A',
    });
    const offeringA2 = await createOffering({
      course: await createCourse({ department: departmentA }),
      semester,
      teacher: teacherB,
      section: 'B',
    });
    const offeringB = await createOffering({
      course: await createCourse({ department: departmentB }),
      semester,
      teacher: teacherB,
      section: 'A',
    });
    await createRoutine({
      offering: offeringA,
      day: 'MONDAY',
      startTime: '09:00',
      endTime: '10:00',
      room: 'A-1',
    });
    await createRoutine({
      offering: offeringA2,
      day: 'TUESDAY',
      startTime: '09:00',
      endTime: '10:00',
      room: 'A-2',
    });
    const routineB = await createRoutine({
      offering: offeringB,
      day: 'WEDNESDAY',
      startTime: '09:00',
      endTime: '10:00',
      room: 'B-1',
    });

    const student = await createStudent({ department: departmentA });
    const admin = await createAdmin();

    const adminList = await api()
      .get('/api/class-routine')
      .set(bearer(makeAccessToken(admin)));
    expect(adminList.status).toBe(200);
    expect(adminList.body.data).toHaveLength(3);
    expect(adminList.body.data[0].courseOffering.teacher.user.email).toBeDefined();

    const studentList = await api()
      .get('/api/class-routine')
      .set(bearer(makeAccessToken(student.user)));
    expect(studentList.status).toBe(200);
    expect(studentList.body.data).toHaveLength(2);
    expect(
      studentList.body.data.every(
        (routine: { courseOffering: { course: { departmentId: string } } }) =>
          routine.courseOffering.course.departmentId === departmentA.id,
      ),
    ).toBe(true);
    expect(studentList.body.data[0].courseOffering.teacher.user.email).toBeUndefined();

    const teacherList = await api()
      .get('/api/class-routine')
      .set(bearer(makeAccessToken(teacherA.user)));
    expect(teacherList.status).toBe(200);
    expect(teacherList.body.data).toHaveLength(1);
    expect(teacherList.body.data[0].courseOfferingId).toBe(offeringA.id);

    await prisma.department.update({
      where: { id: departmentA.id },
      data: { headId: teacherA.id },
    });
    const hodList = await api()
      .get('/api/class-routine')
      .set(bearer(makeAccessToken(teacherA.user)));
    expect(hodList.status).toBe(200);
    expect(hodList.body.data).toHaveLength(2);

    const otherDepartmentSingle = await api()
      .get(`/api/class-routine/${routineB.id}`)
      .set(bearer(makeAccessToken(student.user)));
    expect(otherDepartmentSingle.status).toBe(404);

    const adminSingle = await api()
      .get(`/api/class-routine/${routineB.id}`)
      .set(bearer(makeAccessToken(admin)));
    expect(adminSingle.status).toBe(200);
  });

  it('restricts routine writes to admins and super admins', async () => {
    const department = await createDepartment();
    const teacher = await createTeacher({ department });
    const semester = await createSemester();
    const offering = await createOffering({
      course: await createCourse({ department }),
      semester,
      teacher,
    });
    const student = await createStudent({ department });

    expect(
      (
        await createRoutineViaApi(makeAccessToken(student.user), offering.id)
      ).status,
    ).toBe(403);
    expect(
      (
        await createRoutineViaApi(makeAccessToken(teacher.user), offering.id)
      ).status,
    ).toBe(403);
  });
});
