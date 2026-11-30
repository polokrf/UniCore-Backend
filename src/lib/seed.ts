import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma';

const PRODUCTION_LIKE_ENVIRONMENTS = new Set(['production', 'prod', 'live']);
const DEMO_EMAIL_SUFFIX = '@unicore.demo';

const isProductionLike = (value?: string): boolean =>
  PRODUCTION_LIKE_ENVIRONMENTS.has((value ?? '').trim().toLowerCase());

/**
 * Demo seeding creates known-role accounts, so it needs an explicit opt-in in
 * addition to a non-production MODE/NODE_ENV.
 */
const isDemoSeedAllowed = (): boolean => {
  if (isProductionLike(process.env.MODE) || isProductionLike(process.env.NODE_ENV)) {
    return false;
  }
  return (process.env.ALLOW_DEMO_SEED ?? '').trim().toLowerCase() === 'true';
};

const departments = [
  { name: 'Computer Science & Engineering', code: 'CSE' },
  { name: 'Electrical & Electronic Engineering', code: 'EEE' },
  { name: 'Business Administration', code: 'BBA' },
  { name: 'Civil Engineering', code: 'CE' },
  { name: 'Mechanical Engineering', code: 'ME' },
  { name: 'English', code: 'ENG' },
  { name: 'Mathematics', code: 'MATH' },
  { name: 'Physics', code: 'PHY' },
  { name: 'Chemistry', code: 'CHEM' },
  { name: 'Economics', code: 'ECO' },
];

const courses = [
  {
    code: 'CSE101',
    title: 'Introduction to Programming',
    departmentCode: 'CSE',
  },
  { code: 'EEE101', title: 'Basic Electrical Circuits', departmentCode: 'EEE' },
  { code: 'BBA101', title: 'Principles of Management', departmentCode: 'BBA' },
  { code: 'CE101', title: 'Engineering Mechanics', departmentCode: 'CE' },
  { code: 'ME101', title: 'Thermodynamics', departmentCode: 'ME' },
  { code: 'ENG101', title: 'English Literature', departmentCode: 'ENG' },
  { code: 'MATH101', title: 'Calculus', departmentCode: 'MATH' },
  { code: 'PHY101', title: 'General Physics', departmentCode: 'PHY' },
  { code: 'CHEM101', title: 'General Chemistry', departmentCode: 'CHEM' },
  { code: 'ECO101', title: 'Microeconomics', departmentCode: 'ECO' },
];

const adminNames = [
  'Abdur Rahman',
  'Sabbir Hossain',
  'Mahmudul Hasan',
  'Tanvir Ahmed',
  'Rakibul Islam',
  'Nusrat Jahan',
  'Farhana Akter',
  'Sadia Islam',
  'Mehedi Hasan',
  'Imran Hossain',
];

const teacherNames = [
  'Dr. Arifur Rahman',
  'Dr. Kamal Hossain',
  'Dr. Farzana Akter',
  'Dr. Saiful Islam',
  'Dr. Nusrat Jahan',
  'Dr. Mahbub Alam',
  'Dr. Sharmin Sultana',
  'Dr. Rezaul Karim',
  'Dr. Tahmina Yasmin',
  'Dr. Ashraful Haque',
];

const studentNames = [
  { name: 'Rakib Hasan', gender: 'MALE' },
  { name: 'Sadia Rahman', gender: 'FEMALE' },
  { name: 'Naim Ahmed', gender: 'MALE' },
  { name: 'Mim Akter', gender: 'FEMALE' },
  { name: 'Fahim Hossain', gender: 'MALE' },
  { name: 'Nusrat Islam', gender: 'FEMALE' },
  { name: 'Sakib Al Hasan', gender: 'MALE' },
  { name: 'Sumaiya Akter', gender: 'FEMALE' },
  { name: 'Tamim Iqbal', gender: 'MALE' },
  { name: 'Jannatul Ferdous', gender: 'FEMALE' },
] as const;

const main = async () => {
  // Never seed on top of an environment that may contain real accounts.
  const nonDemoUsers = await prisma.user.count({
    where: { NOT: { email: { endsWith: DEMO_EMAIL_SUFFIX } } },
  });
  if (nonDemoUsers > 0) {
    console.log('Demo seeding skipped: non-demo user accounts already exist.');
    return;
  }

  console.log('Starting UniCore database seeding...');

  const salt = Number(process.env.PASSWORD_SALT) || 10;
  const demoPassword = crypto.randomBytes(12).toString('base64url');
  const passwordHash = await bcrypt.hash(demoPassword, salt);

  // This password only exists for this run and guard prevents production-like
  // environments from reaching this point.
  console.log('Demo seed password (development only):', demoPassword);

  // =====================================
  // 1. DEPARTMENTS
  // =====================================

  const departmentMap = new Map<string, string>();

  for (const department of departments) {
    const result = await prisma.department.upsert({
      where: { code: department.code },
      update: {},
      create: {
        ...department,
        description: `${department.name} academic department.`,
      },
    });

    departmentMap.set(department.code, result.id);
  }

  console.log('10 Departments completed.');

  // =====================================
  // 2. SEMESTER
  // =====================================

  const semester = await prisma.semester.upsert({
    where: {
      term_year: {
        term: 'FALL',
        year: 2026,
      },
    },
    update: {},
    create: {
      term: 'FALL',
      year: 2026,
      startDate: new Date('2026-09-01'),
      endDate: new Date('2026-12-31'),
      isCurrent: true,
      enrollmentOpen: true,
    },
  });

  console.log('Semester completed.');

  // =====================================
  // 3. ADMINS
  // =====================================

  for (let i = 0; i < adminNames.length; i++) {
    const name = adminNames[i];
    const email = `admin${i + 1}@unicore.demo`;

    await prisma.user.upsert({
      where: { email },
      // Do not change role/verification/activation for existing accounts.
      update: {},
      create: {
        name,
        email,
        password: passwordHash,
        role: 'ADMIN',
        isActive: true,
        isEmailVerified: true,
      },
    });
  }

  console.log('10 Admin accounts completed.');

  // =====================================
  // 4. TEACHERS + PROFILES + DEPARTMENT HEAD
  // =====================================

  const teacherMap = new Map<string, string>(); // departmentCode -> teacherProfileId

  for (let i = 0; i < teacherNames.length; i++) {
    const department = departments[i];
    const departmentId = departmentMap.get(department.code)!;
    const name = teacherNames[i];
    const n = i + 1;
    const email = `teacher${n}@unicore.demo`;

    const user = await prisma.user.upsert({
      where: { email },
      update: {},
      create: {
        name,
        email,
        password: passwordHash,
        role: 'TEACHER',
        isActive: true,
        isEmailVerified: true,
      },
    });

    const teacher = await prisma.teacherProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        departmentId,
        employeeId: `DEMO-T-${String(n).padStart(3, '0')}`,
        designation: 'Assistant Professor',
        phone: `01700000${String(n).padStart(3, '0')}`,
        qualification: 'MSc',
        specialization: department.name,
        bio: `Demo teacher ${n}`,
        joiningDate: new Date('2024-01-15'),
        status: 'APPROVED',
      },
    });

    // Only assign a head when the department does not already have one.
    await prisma.department.updateMany({
      where: { id: departmentId, headId: null },
      data: { headId: teacher.id },
    });

    teacherMap.set(department.code, teacher.id);
  }

  console.log('10 Teachers, profiles and department heads completed.');

  // =====================================
  // 5. STUDENTS + PROFILES
  // =====================================

  for (let i = 0; i < studentNames.length; i++) {
    const department = departments[i];
    const departmentId = departmentMap.get(department.code)!;
    const { name, gender } = studentNames[i];
    const n = i + 1;
    const email = `student${n}@unicore.demo`;

    const user = await prisma.user.upsert({
      where: { email },
      update: {},
      create: {
        name,
        email,
        password: passwordHash,
        role: 'STUDENT',
        isActive: true,
        isEmailVerified: true,
      },
    });

    await prisma.studentProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        departmentId,
        studentId: `DEMO-S-${String(n).padStart(3, '0')}`,
        batch: 2024,
        semester: 3,
        phone: `01800000${String(n).padStart(3, '0')}`,
        dateOfBirth: new Date('2003-05-10'),
        gender,
        address: 'Rajshahi, Bangladesh',
        status: 'APPROVED',
      },
    });
  }

  console.log('10 Students and profiles completed.');

  // =====================================
  // 6. COURSES
  // =====================================

  const courseMap = new Map<string, string>();

  for (const course of courses) {
    const departmentId = departmentMap.get(course.departmentCode)!;

    const result = await prisma.course.upsert({
      where: { code: course.code },
      update: {},
      create: {
        code: course.code,
        title: course.title,
        credit: 3,
        departmentId,
        description: `${course.title} - Demo course.`,
      },
    });

    courseMap.set(course.code, result.id);
  }

  console.log('10 Courses completed.');

  // =====================================
  // 7. COURSE OFFERINGS
  // =====================================

  for (let i = 0; i < courses.length; i++) {
    const course = courses[i];
    const courseId = courseMap.get(course.code)!;
    const teacherId = teacherMap.get(course.departmentCode)!;

    await prisma.courseOffering.upsert({
      where: {
        courseId_semesterId_section: {
          courseId,
          semesterId: semester.id,
          section: 'A',
        },
      },
      update: {},
      create: {
        courseId,
        semesterId: semester.id,
        teacherId,
        section: 'A',
        capacity: 40,
        fee: 3000 + i * 500,
      },
    });
  }

  console.log('10 Course Offerings completed.');

  console.log('\n=================================');
  console.log('UniCore Database Seeding Complete');
  console.log('=================================');
  console.log('Total Users: 30');
  console.log('Admins: 10');
  console.log('Teachers: 10 (each is head of their department)');
  console.log('Students: 10');
  console.log('Departments: 10');
  console.log('Courses: 10');
  console.log('Course Offerings: 10');
  // console.log(`Password: ${}`);
};

export const seedDatabase = async () => {
  if (!isDemoSeedAllowed()) {
    console.log(
      'Demo seeding skipped: require ALLOW_DEMO_SEED=true and non-production MODE/NODE_ENV.',
    );
    return;
  }

  try {
    await main();
  } catch (error) {
    console.error('Database seeding failed:', error);
    throw error;
  }
};
