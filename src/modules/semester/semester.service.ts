import { prisma } from '../../lib/prisma';
import { IQuery, ISemester, ISemesterUpdate } from './semester.interface';
import { AppError } from '../../utils/AppError';
import { Prisma } from '../../../generated/prisma/client';
import { SemesterTerm } from '../../../generated/prisma/enums';
import { createSemester as createSemesterSchema } from './semsster.zod.valid';


const createSemester = async (payload: ISemester) => {
  const { term, year, startDate, endDate, enrollmentOpen, isCurrent } = payload;

  const isExitSemester = await prisma.semester.findUnique({
    where: {
      term_year: {
        term,
        year,
      },
    },
  });

  if (isExitSemester) {
    throw new AppError(409, 'this Semester already exists');
  }

  const result = await prisma.semester.create({
    data: {
      term,
      year,
      startDate,
      endDate,
      ...(enrollmentOpen !== undefined && { enrollmentOpen }),
      ...(isCurrent !== undefined && { isCurrent }),
    },
  });

  return result;
};

const normalizePagination = (query: IQuery) => {
  const requestedPage = Number(query.page);
  const requestedLimit = Number(query.limit);
  const page = Number.isFinite(requestedPage)
    ? Math.max(Math.trunc(requestedPage), 1)
    : 1;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 100)
    : 10;
  return { page, limit, skip: (page - 1) * limit };
};

const getAllSemester = async (query:IQuery) => {

  const {search,isActive}=query

  const active = isActive === 'ACTIVE' ? true :isActive === 'BLOCKED' ? false : undefined
  const { page, limit, skip } = normalizePagination(query)

  const matchedTerms = search
    ? Object.values(SemesterTerm).filter(term =>
        term.toLowerCase().includes(search.toLowerCase()),
      )
    : []

  const searchFilters: Prisma.SemesterWhereInput[] = []
  if (matchedTerms.length > 0) {
    searchFilters.push({ term: { in: matchedTerms } })
  }
  const numericYear = Number(search)
  if (search && Number.isFinite(numericYear)) {
    searchFilters.push({ year: { equals: numericYear } })
  }

  const where: Prisma.SemesterWhereInput = {
    ...(active !== undefined && {
      isCurrent: active,
    }),

    ...(search && searchFilters.length > 0 && {
      OR: searchFilters
    })
    
  };


  const result = await prisma.semester.findMany({
    where,
    skip,
    take: limit
  });

  const total =await prisma.semester.count({
  where
  }) 



  return {
    data: result,
    meta:{
      page,
      limit,
      skip,
      total,
      totalPage : Math.ceil(total / limit)

    }
  };
};

const getSingleSemester = async (id: string) => {
  const result = await prisma.semester.findUniqueOrThrow({
    where: {
      id: id,
    },
  });

  return result;
};

const updateSemester = async (payload: ISemesterUpdate, id: string) => {
  // A partial payload can break the term/year/date invariants that create
  // validates. Merge it with the stored row and validate the whole result.
  const existing = await prisma.semester.findUniqueOrThrow({ where: { id } });
  const merged = { ...existing, ...payload };

  const validation = createSemesterSchema.safeParse({
    term: merged.term,
    year: merged.year,
    startDate: merged.startDate,
    endDate: merged.endDate,
  });
  if (!validation.success) {
    throw new AppError(
      400,
      validation.error.issues[0]?.message ?? 'invalid semester data',
    );
  }

  try {
    return await prisma.semester.update({
      where: { id },
      data: {
        term: merged.term,
        year: merged.year,
        startDate: merged.startDate,
        endDate: merged.endDate,
        ...(payload.isActive !== undefined && { isCurrent: payload.isActive }),
        ...(payload.enrollmentOpen !== undefined && {
          enrollmentOpen: payload.enrollmentOpen,
        }),
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new AppError(409, 'this Semester already exists');
    }
    throw error;
  }
};

export const semesterService = {
  createSemester,
  getAllSemester,
  getSingleSemester,
  updateSemester,
};
