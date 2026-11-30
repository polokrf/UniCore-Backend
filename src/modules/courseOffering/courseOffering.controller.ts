import { NextFunction, Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';

import response from '../../utils/clientResponse';
import { AppError } from '../../utils/AppError';
import { courseOfferingService } from './courseOffering.service';
import { RequestUser } from '../../middleWear/auth';
import { listOfferings } from './courseOffering.zod.valid';

const createCourseOffering = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const result = await courseOfferingService.createCourseOffering(req.body);

    response(res, {
      status: 201,
      success: true,
      message: 'create courseOffering successful',
      data: result,
    });
  },
);

const getAllCourseOffering = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    // zodValid only reads req.body; parse query parameters here.
    const parsed = listOfferings.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(
        400,
        parsed.error.issues[0]?.message ?? 'invalid query parameters',
      );
    }
    const result = await courseOfferingService.getAllCourseOffering(parsed.data);

    response(res, {
      status: 200,
      success: true,
      message: 'Course Offer retrieve successfully',
      data: result,
    });
  },
);
const getSingleCourseOffering = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const id = req.params.id;

    const result = await courseOfferingService.getSingleCourseOffering(
      id as string,
    );

    response(res, {
      status: 200,
      success: true,
      message: 'course offering retrieve successfully',
      data: result,
    });
  },
);

const updateCourseOffering = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const id = req.params.id;
    const result = await courseOfferingService.updateCourseOffering(
      req.body,
      id as string,
    );

    response(res, {
      status: 200,
      success: true,
      message: 'course offering  update successful',
      data: result,
    });
  },
);
const assignCourseOfferingTeacher = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const id = req.params.id;
    const result = await courseOfferingService.assignCourseOfferingTeacher(
      req.body,
      id as string,
    );

    response(res, {
      status: 200,
      success: true,
      message: 'teacher assigned to the course offering successfully',
      data: result,
    });
  },
);

const getRoster = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const result = await courseOfferingService.getRoster(
      req.params.id as string,
      req.user as RequestUser,
      req.query,
    );
    response(res, {
      status: 200,
      success: true,
      message: 'class roster retrieve successfully',
      data: result,
    });
  },
);

export const courseOfferingController = {
  createCourseOffering,
  getAllCourseOffering,
  getSingleCourseOffering,
  updateCourseOffering,
  assignCourseOfferingTeacher,
  getRoster,
};
