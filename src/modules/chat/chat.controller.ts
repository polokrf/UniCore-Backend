import { Request, Response } from "express";
import catchAsync from "../../utils/catchAsync";
import { chatService } from "./chat.service";
import response from "../../utils/clientResponse";
import { AppError } from "../../utils/AppError";

const sendMessage = catchAsync(async(req:Request,res:Response)=>{
  const userId = req.user?.userId
  if (!userId) {
    throw new AppError(401, 'forbidden access')
  }
  const result = await chatService.sendMessage(req.body, userId)

  response(res,{
    status:200,
    success:true,
    message:'ai give ans successfully',
    data:result
  })
})


export const chatController ={
  sendMessage
}