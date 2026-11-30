import { fa } from 'zod/v4/locales';
import { Prisma, Role } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { RequestUser } from '../../middleWear/auth';
import { IClassRoutine, IClassRoutineUpdate } from './routine.interface';
import { AppError } from '../../utils/AppError';

// Serialize every writer that cares about the same (day, room) and/or
// (day, teacher) pair. Keys are sorted so concurrent creates/updates always
// acquire locks in the same order and cannot deadlock each other.
const withRoutineConflictLocks = async <T>(
  db: Prisma.TransactionClient,
  day: IClassRoutine['day'],
  room: string,
  teacherId: string | null,
  run: () => Promise<T>,
): Promise<T> => {
  const lockKeys = [
    `unicore:routine:room:${day}:${room}`,
    ...(teacherId ? [`unicore:routine:teacher:${day}:${teacherId}`] : []),
  ].sort();

  for (const key of lockKeys) {
    // Select a scalar so Prisma never has to deserialize the function's
    // `void` return type, which the pg driver adapter cannot map.
    await db.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${key}::text))) AS lock`;
  }

  return run();
};

const createClassRoutine = async (payload: IClassRoutine) => {
  const { courseOfferingId, day, startTime, endTime, room } = payload;

  return prisma.$transaction(async tx => {
    const courseOffering = await tx.courseOffering.findFirstOrThrow({
      where: {
        id: courseOfferingId,
      },
    });

    if (!courseOffering.isActive) {
      throw new AppError(409, 'this course not active');
    }

    if (!courseOffering.teacherId) {
      throw new AppError(409, 'No teacher assigned to this course');
    }

    const isTeacher = await tx.teacherProfile.findFirstOrThrow({
      where: {
        id: courseOffering.teacherId,
      },
      include: {
        user: {
          select: {
            isActive: true,
          },
        },
      },
    });

    if (!isTeacher.user.isActive || isTeacher.status !== 'APPROVED') {
      throw new AppError(409, 'this class teacher not active or approved');
    }

    return withRoutineConflictLocks(
      tx,
      day,
      room,
      courseOffering.teacherId,
      async () => {
        const classRoutine = await tx.classRoutine.findUnique({
          where: {
            courseOfferingId_day_startTime_endTime: {
              courseOfferingId,
              day,
              startTime,
              endTime,
            },
          },
        });

        if (classRoutine) {
          throw new AppError(409, 'this routine slot already exist class');
        }

        const roomConflict = await tx.classRoutine.findFirst({
          where: {
            day,
            room,
            isActive: true,
            startTime: {
              lt: endTime,
            },

            endTime: {
              gt: startTime,
            },
          },
        });

        if (roomConflict) {
          throw new AppError(409, 'This room is already booked at this time');
        }

        // Same rule as updateRoutine and assignCourseOfferingTeacher: the
        // offering's teacher cannot have two overlapping classes on one day
        // (touching times such as 10:30-11:00 after 09:00-10:30 are fine).
        // The offering's own other routines count too, and inactive routines
        // never block.
        const teacherConflict = await tx.classRoutine.findFirst({
          where: {
            day,
            isActive: true,
            startTime: { lt: endTime },
            endTime: { gt: startTime },
            courseOffering: { teacherId: isTeacher.id },
          },
          include: { courseOffering: { include: { course: true } } },
        });

        if (teacherConflict) {
          throw new AppError(
            409,
            `This teacher already has a class at this time (${teacherConflict.courseOffering.course.code}, ${teacherConflict.day} ${teacherConflict.startTime}-${teacherConflict.endTime})`,
          );
        }

        return tx.classRoutine.create({
          data: {
            courseOfferingId,
            day,
            startTime,
            endTime,
            room,
          },
        });
      },
    );
  });
};

// One definition of the role-based scope, shared by list and single reads.
// Admin / SUPER_ADMIN are unrestricted; students see their department's
// routines and teachers see either their department (HOD) or own classes.
const buildRoutineWhere = async (
  user: RequestUser,
): Promise<Prisma.ClassRoutineWhereInput> => {
  const where: Prisma.ClassRoutineWhereInput = {
    isActive: true,
  };

  if (user.role === Role.STUDENT) {
    const student = await prisma.studentProfile.findUniqueOrThrow({
      where: {
        userId: user.userId,
      },
      select: {
        departmentId: true,
      },
    });

    where.courseOffering = {
      course: {
        departmentId: student.departmentId,
      },
    };
  }

  if (user.role === Role.TEACHER) {
    const teacher = await prisma.teacherProfile.findUniqueOrThrow({
      where: {
        userId: user.userId,
      },
      select: {
        id: true,
        departmentId: true,
        headOfDepartment: {
          select: {
            id: true,
          },
        },
      },
    });

    where.courseOffering = teacher.headOfDepartment
      ? {
          course: {
            departmentId: teacher.departmentId,
          },
        }
      : {
          teacherId: teacher.id,
        };
  }

  return where;
};

// Teacher email addresses are only for admins; students and teachers get the
// teacher's name but not contact details.
const buildRoutineInclude = (user: RequestUser): Prisma.ClassRoutineInclude => ({
  courseOffering: {
    include: {
      course: true,
      semester: true,
      teacher: {
        include: {
          user: {
            select:
              user.role === Role.ADMIN || user.role === Role.SUPER_ADMIN
                ? { name: true, email: true }
                : { name: true },
          },
        },
      },
    },
  },
});

const getAllClassRoutine = async (user: RequestUser) => {
  const routine = await prisma.classRoutine.findMany({
    where: await buildRoutineWhere(user),
    include: buildRoutineInclude(user),

    orderBy: [
      {
        day: 'asc',
      },
      {
        startTime: 'asc',
      },
    ],
  });

  return routine;
};

const getSingleRoutine = async (id: string, user: RequestUser) => {
  // Same role-based scope as getAllClassRoutine, plus the requested id.
  const scope = await buildRoutineWhere(user);
  const result = await prisma.classRoutine.findFirstOrThrow({
    where: { ...scope, id },
    include: buildRoutineInclude(user),
  });

  return result;
};

const updateRoutine = async (id: string, payload: IClassRoutineUpdate) => {
  const { day, startTime, endTime, room } = payload;
  const existing = await prisma.classRoutine.findUniqueOrThrow({
    where: {
      id: id,
    },
    include: {
      courseOffering: true,
    },
  });

  const newDay = day ?? existing.day;
  const newRoom = room ?? existing.room;

  // times are stored as "HH:mm" text; zero-padded 24h text compares correctly
  const newStartTime = startTime ?? existing.startTime;
  const newEndTime = endTime ?? existing.endTime;

  if (newStartTime >= newEndTime) {
    throw new AppError(400, 'End time must be after start time');
  }

  const teacherId = existing.courseOffering.teacherId;

  // Conflict checks and the write share one transaction and the same locks as
  // createClassRoutine, so two overlapping bookings cannot both pass.
  return prisma.$transaction(async tx =>
    withRoutineConflictLocks(tx, newDay, newRoom, teacherId, async () => {
      const isRoutine = await tx.classRoutine.findUniqueOrThrow({
        where: { id },
        include: { courseOffering: true },
      });

      const currentStartTime = startTime ?? isRoutine.startTime;
      const currentEndTime = endTime ?? isRoutine.endTime;

      if (currentStartTime >= currentEndTime) {
        throw new AppError(400, 'End time must be after start time');
      }

      const roomConflict = await tx.classRoutine.findFirst({
        where: {
          id: {
            not: id,
          },
          day: newDay,
          room: newRoom,
          isActive: true,
          startTime: {
            lt: currentEndTime,
          },
          endTime: {
            gt: currentStartTime,
          },
        },
      });

      if (roomConflict) {
        throw new AppError(409, 'This room is already booked at this time');
      }

      const currentTeacherId = isRoutine.courseOffering.teacherId;

      if (currentTeacherId) {
        const teacherConflict = await tx.classRoutine.findFirst({
          where: {
            id: {
              not: id,
            },
            day: newDay,
            isActive: true,
            startTime: {
              lt: currentEndTime,
            },
            endTime: {
              gt: currentStartTime,
            },
            courseOffering: {
              teacherId: currentTeacherId,
            },
          },
        });

        if (teacherConflict) {
          throw new AppError(409, 'This teacher already has a class at this time');
        }
      }

      return tx.classRoutine.update({
        where: {
          id,
        },
        data: {
          ...(day !== undefined && {
            day: day,
          }),

          ...(startTime !== undefined && {
            startTime: currentStartTime,
          }),

          ...(endTime !== undefined && {
            endTime: currentEndTime,
          }),

          ...(room !== undefined && {
            room: newRoom,
          }),
        },
      });
    }),
  );
};

const deleteClassRoutine = async (id: string) => {
  const isRoutine = await prisma.classRoutine.findUnique({
    where: {
      id,
    },
  });

  if (!isRoutine) {
    throw new AppError(404, 'this routine is missing');
  }

  if (!isRoutine.isActive) {
    throw new AppError(409, 'this routine already deleted');
  }

  await prisma.classRoutine.update({
    where: {
      id,
    },
    data: {
      isActive: false,
    },
  });
};

export const routineService = {
  createClassRoutine,
  getAllClassRoutine,
  getSingleRoutine,
  updateRoutine,
  deleteClassRoutine,
};
