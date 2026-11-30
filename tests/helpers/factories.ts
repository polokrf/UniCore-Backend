import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  EnrollmentStatus,
  PaymentAttemptStatus,
  PaymentStatus,
  Role,
  SemesterTerm,
} from '../../generated/prisma/enums';
import { prisma } from './db';

const uid = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

const hash = (password: string) => bcrypt.hash(password, 4);

export type UserFactoryInput = {
  name?: string;
  email?: string;
  password?: string;
  role?: Role;
  isActive?: boolean;
  isEmailVerified?: boolean;
};

export const createUser = async (input: UserFactoryInput = {}) => {
  const password = input.password ?? 'Password123!';
  return prisma.user.create({
    data: {
      name: input.name ?? 'Test User',
      email: input.email ?? `${uid('user')}@example.test`,
      password: await hash(password),
      role: input.role ?? Role.USER,
      isActive: input.isActive ?? true,
      isEmailVerified: input.isEmailVerified ?? true,
    },
  });
};

export type DepartmentFactoryInput = {
  name?: string;
  code?: string;
  description?: string;
  isActive?: boolean;
};

export const createDepartment = async (input: DepartmentFactoryInput = {}) =>
  prisma.department.create({
    data: {
      name: input.name ?? 'Computer Science',
      code: input.code ?? uid('DEPT'),
      description: input.description ?? 'Test department',
      isActive: input.isActive ?? true,
    },
  });

type Department = Awaited<ReturnType<typeof createDepartment>>;
type User = Awaited<ReturnType<typeof createUser>>;

export type StudentFactoryInput = {
  user?: User;
  department?: Department;
  status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  studentId?: string | null;
  batch?: number | null;
  semester?: number | null;
  phone?: string | null;
};

export const createStudent = async (input: StudentFactoryInput = {}) => {
  const department = input.department ?? (await createDepartment());
  const user =
    input.user ??
    (await createUser({
      role: Role.STUDENT,
      name: 'Test Student',
      isEmailVerified: true,
    }));

  return prisma.studentProfile.create({
    data: {
      userId: user.id,
      departmentId: department.id,
      status: input.status ?? 'APPROVED',
      studentId:
        input.studentId === undefined ? uid('STUDENT') : input.studentId,
      batch: input.batch ?? 2024,
      semester: input.semester ?? 1,
      phone: input.phone ?? '01700000000',
    },
    include: { user: true, department: true },
  });
};

export type TeacherFactoryInput = {
  user?: User;
  department?: Department;
  status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  employeeId?: string | null;
  designation?: string;
};

export const createTeacher = async (input: TeacherFactoryInput = {}) => {
  const department = input.department ?? (await createDepartment());
  const user =
    input.user ??
    (await createUser({
      role: Role.TEACHER,
      name: 'Test Teacher',
      isEmailVerified: true,
    }));

  return prisma.teacherProfile.create({
    data: {
      userId: user.id,
      departmentId: department.id,
      status: input.status ?? 'APPROVED',
      employeeId:
        input.employeeId === undefined ? uid('EMP') : input.employeeId,
      designation: input.designation ?? 'Lecturer',
      qualification: 'MSc',
      specialization: 'Software Engineering',
      bio: 'Test teacher bio',
    },
    include: { user: true, department: true },
  });
};

export type SemesterFactoryInput = {
  term?: SemesterTerm;
  year?: number;
  startDate?: Date;
  endDate?: Date;
  isCurrent?: boolean;
  enrollmentOpen?: boolean;
};

export const createSemester = async (input: SemesterFactoryInput = {}) => {
  const now = Date.now();
  return prisma.semester.create({
    data: {
      term: input.term ?? SemesterTerm.FALL,
      year: input.year ?? new Date().getUTCFullYear(),
      startDate: input.startDate ?? new Date(now - 30 * 24 * 60 * 60 * 1000),
      endDate: input.endDate ?? new Date(now + 30 * 24 * 60 * 60 * 1000),
      isCurrent: input.isCurrent ?? true,
      enrollmentOpen: input.enrollmentOpen ?? true,
    },
  });
};

type Semester = Awaited<ReturnType<typeof createSemester>>;

export type CourseFactoryInput = {
  department?: Department;
  code?: string;
  title?: string;
  description?: string;
  credit?: number;
  isActive?: boolean;
};

export const createCourse = async (input: CourseFactoryInput = {}) => {
  const department = input.department ?? (await createDepartment());
  return prisma.course.create({
    data: {
      departmentId: department.id,
      code: input.code ?? uid('COURSE'),
      title: input.title ?? 'Introduction to Testing',
      description: input.description ?? 'A test course',
      credit: input.credit ?? 3,
      isActive: input.isActive ?? true,
    },
    include: { department: true },
  });
};

type Course = Awaited<ReturnType<typeof createCourse>>;

export type OfferingFactoryInput = {
  course?: Course;
  semester?: Semester;
  teacher?: Awaited<ReturnType<typeof createTeacher>> | null;
  section?: string;
  capacity?: number | null;
  fee?: number | null;
  isActive?: boolean;
};

export const createOffering = async (input: OfferingFactoryInput = {}) => {
  const course = input.course ?? (await createCourse());
  const semester = input.semester ?? (await createSemester());
  return prisma.courseOffering.create({
    data: {
      courseId: course.id,
      semesterId: semester.id,
      teacherId: input.teacher?.id,
      section: input.section ?? 'A',
      capacity: input.capacity === undefined ? 30 : input.capacity,
      fee: input.fee === undefined ? 1000 : input.fee,
      isActive: input.isActive ?? true,
    },
    include: {
      course: { include: { department: true } },
      semester: true,
      teacher: { include: { user: true } },
    },
  });
};

type Offering = Awaited<ReturnType<typeof createOffering>>;
type Student = Awaited<ReturnType<typeof createStudent>>;

export type EnrollmentFactoryInput = {
  student: Student;
  offering: Offering;
  status?: EnrollmentStatus;
  enrolledAt?: Date | null;
};

export const createEnrollment = async (input: EnrollmentFactoryInput) =>
  prisma.enrollment.create({
    data: {
      studentId: input.student.id,
      courseOfferingId: input.offering.id,
      status: input.status ?? EnrollmentStatus.PENDING,
      enrolledAt:
        input.enrolledAt === undefined
          ? input.status === EnrollmentStatus.CONFIRMED
            ? new Date()
            : null
          : input.enrolledAt,
    },
    include: {
      student: { include: { user: true } },
      courseOffering: { include: { course: true, semester: true } },
    },
  });

type Enrollment = Awaited<ReturnType<typeof createEnrollment>>;

export type PaymentFactoryInput = {
  enrollment: Enrollment;
  status?: PaymentStatus;
  amount?: number;
  merchantInvoiceNumber?: string | null;
  bkashPaymentId?: string | null;
  bkashTrxId?: string | null;
  payerReference?: string | null;
};

export const createPayment = async (input: PaymentFactoryInput) =>
  prisma.payment.create({
    data: {
      enrollmentId: input.enrollment.id,
      status: input.status ?? PaymentStatus.PENDING,
      amount: input.amount ?? 1000,
      currency: 'BDT',
      merchantInvoiceNumber: input.merchantInvoiceNumber ?? uid('INV'),
      bkashPaymentId: input.bkashPaymentId ?? uid('BK'),
      bkashTrxId: input.bkashTrxId ?? null,
      payerReference: input.payerReference ?? input.enrollment.student.user.email,
    },
  });

type Payment = Awaited<ReturnType<typeof createPayment>>;

export type AttemptFactoryInput = {
  enrollment: Enrollment;
  payment: Payment;
  attemptNumber?: number;
  status?: PaymentAttemptStatus;
  merchantInvoiceNumber?: string;
  callbackToken?: string;
  bkashPaymentId?: string | null;
  activeEnrollmentId?: string | null;
  amount?: number;
  resolution?: 'CREATE' | 'CALLBACK' | 'EXECUTE' | 'QUERY' | 'MANUAL' | null;
  expiresAt?: Date | null;
};

export const createAttempt = async (input: AttemptFactoryInput) =>
  prisma.paymentAttempt.create({
    data: {
      enrollmentId: input.enrollment.id,
      paymentId: input.payment.id,
      attemptNumber: input.attemptNumber ?? 1,
      status: input.status ?? PaymentAttemptStatus.ACTIVE,
      merchantInvoiceNumber: input.merchantInvoiceNumber ?? uid('UNI'),
      callbackToken: input.callbackToken ?? randomUUID(),
      bkashPaymentId:
        input.bkashPaymentId === undefined
          ? input.payment.bkashPaymentId
          : input.bkashPaymentId,
      activeEnrollmentId:
        input.activeEnrollmentId === undefined
          ? input.enrollment.id
          : input.activeEnrollmentId,
      amount: input.amount ?? input.payment.amount,
      currency: 'BDT',
      payerReference: input.enrollment.student.user.email,
      resolution: input.resolution ?? null,
      expiresAt: input.expiresAt ?? null,
    },
  });

export type ResultFactoryInput = {
  enrollment: Enrollment;
  marks?: number;
  published?: boolean;
};

export const createResult = async (input: ResultFactoryInput) =>
  prisma.result.create({
    data: {
      enrollmentId: input.enrollment.id,
      marks: input.marks ?? 80,
      published: input.published ?? false,
    },
  });

export type RoutineFactoryInput = {
  offering: Offering;
  day?:
    | 'SATURDAY'
    | 'SUNDAY'
    | 'MONDAY'
    | 'TUESDAY'
    | 'WEDNESDAY'
    | 'THURSDAY'
    | 'FRIDAY';
  startTime?: string;
  endTime?: string;
  room?: string;
  isActive?: boolean;
};

export const createRoutine = async (input: RoutineFactoryInput) =>
  prisma.classRoutine.create({
    data: {
      courseOfferingId: input.offering.id,
      day: input.day ?? 'MONDAY',
      startTime: input.startTime ?? '09:00',
      endTime: input.endTime ?? '10:00',
      room: input.room ?? uid('ROOM'),
      isActive: input.isActive ?? true,
    },
  });

export const createAdmin = async (
  overrides: UserFactoryInput = {},
): Promise<User> =>
  createUser({
    role: Role.ADMIN,
    name: 'Test Admin',
    ...overrides,
  });

export const createSuperAdmin = async (
  overrides: UserFactoryInput = {},
): Promise<User> =>
  createUser({
    role: Role.SUPER_ADMIN,
    name: 'Test Super Admin',
    ...overrides,
  });

export { uid };
