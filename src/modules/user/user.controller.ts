import { NextFunction, Request,  Response } from "express";
import catchAsync from "../../utils/catchAsync";
import { userService } from "./user.service";
import response from "../../utils/clientResponse";
import { AppError } from "../../utils/AppError";

const updateUserPhoto = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const userId= req.user?.userId
  const buffer = req.file?.buffer
  if (!buffer || buffer.length === 0) {
    throw new AppError(400, 'image is required')
  }
  const result = await userService.updateUserPhoto(buffer, userId as string)
  
  response(res, {
    status: 200,
    success: true,
    message: 'image upload successfully',
    data:result
  })
})
const updateUserStatus = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const id= req.params.id
  const status = req.body?.status as 'Active' | 'Blocked'
  const result = await userService.updateUserStatus(status, id as string)
  
  response(res, {
    status: 200,
    success: true,
    message: `user is ${status} SuccessFully`,
    data:result
  })
})



export const userController = {
  updateUserPhoto,
  updateUserStatus
}