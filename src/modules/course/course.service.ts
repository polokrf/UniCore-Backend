import { prisma } from '../../lib/prisma';
import { ICourse, ICourseUpdate, IQuery } from './course.interface';
import { AppError } from '../../utils/AppError';
import { Prisma } from '../../../generated/prisma/browser';

const createCourse = async (payload: ICourse) => {
  const { departmentId, code, title, description, credit } = payload;

  const isExitCourse = await prisma.course.findUnique({
    where: {
      code: code,
    },
  });

  if (isExitCourse) {
    throw new AppError(409, 'this course already created');
  }

  const result = await prisma.course.create({
    data: {
      departmentId,
      code,
      title,
      description,
      credit,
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

const getAllCourse = async (query:IQuery) => {
  const { search, isActive } = query;
  const active = isActive === 'ACTIVE' ? true : isActive === 'BLOCKED' ? false : undefined;

  const { page, limit, skip } = normalizePagination(query);


 const where : Prisma.CourseWhereInput={
   ...(active !== undefined && {
    isActive:active
   }),
   ...(search && {
    title:{
      contains:search,
      mode:'insensitive'
    }
   })
 }

  const result = await prisma.course.findMany({
    where,
    skip,
    take: limit
  });

 const total = await prisma.course.count({
  where
 })

   return {
     data: result,
     meta: {
       page,
       limit,
       skip,
       total,
       totalPage: Math.ceil(total / limit),
     },
   };
};

const getSingleCourse = async (id: string) => {
  const result = await prisma.course.findUniqueOrThrow({
    where: {
      id: id,
      isActive: true,
    },
  });

  return result;
};

const updateCourse = async (payload: ICourseUpdate, id: string) => {
  const { code, title, description, credit } = payload;
  const result = await prisma.course.update({
    where: {
      id: id,
    },
    data: {
      ...(code !== undefined && { code }),
      ...(title !== undefined && { title }),
      ...(description !== undefined && { description }),
      ...(credit !== undefined && { credit }),
    },
  });

  return result;
};

export const courseService = {
  createCourse,
  getAllCourse,
  getSingleCourse,
  updateCourse,
};
