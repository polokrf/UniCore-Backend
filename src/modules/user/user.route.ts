import express from 'express'
import * as z from 'zod'
import { userController } from './user.controller'
import upload from '../../lib/multer'
import auth from '../../middleWear/auth'
import zodValid from '../../middleWear/zodValid'
import { Role } from '../../../generated/prisma/enums'



const router = express.Router()


router.patch('/update-profile-photo',auth(Role.ADMIN,Role.TEACHER,Role.SUPER_ADMIN,Role.STUDENT,Role.USER), upload.single('image'),userController.updateUserPhoto)
router.patch('/update-status/:id',auth(Role.ADMIN,Role.SUPER_ADMIN),zodValid(z.object({ status: z.enum(['Active','Blocked']) })),userController.updateUserStatus)

export const userRouter = router
