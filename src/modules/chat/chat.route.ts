import { Router } from "express";
import auth from "../../middleWear/auth";
import { publicApiRateLimit } from "../../middleWear/rateLimit";
import zodValid from "../../middleWear/zodValid";
import { SendChatMessageZodSchema } from "./chat.validation";
import { chatController } from "./chat.controller";

const router = Router()

// Chat calls an external paid model, so require an authenticated user and
// apply the shared public-API limiter before validation/controller work.
router.post('/', auth(), publicApiRateLimit, zodValid(SendChatMessageZodSchema), chatController.sendMessage)

export const chatRoutes = router
