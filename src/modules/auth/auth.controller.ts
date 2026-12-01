import { CookieOptions, NextFunction, Request, Response } from "express";
import catchAsync from "../../utils/catchAsync";
import { authService } from "./auth.service";
import response from "../../utils/clientResponse";
import config from "../../config";
import { jwtToken } from "../../utils/jwt";

const authCookieOptions = (maxAgeMs?: number): CookieOptions => ({
  httpOnly: true,
  secure: config.mode === 'production',
  sameSite: config.mode === 'production' ? 'none' : 'lax',
  path: '/',
  ...(maxAgeMs === undefined ? {} : { maxAge: maxAgeMs }),
});
const setAuthCookies = (
  res: Response,
  accessToken: string,
  refreshToken: string,
): void => {
  res.cookie(
    "accessToken",
    accessToken,
    authCookieOptions(jwtToken.getTokenMaxAgeMs(accessToken)),
  );
  res.cookie(
    "refreshToken",
    refreshToken,
    authCookieOptions(jwtToken.getTokenMaxAgeMs(refreshToken)),
  );
};

const userRegister = catchAsync(async (req:Request, res:Response, next:NextFunction) => {
   await authService.userRegister(req.body)

  response(res, {
    status: 200,
    success: true,
    message: 'Plz check your email  send a verify otp',
    data: null,
  });
})

const registerEmailVerify = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const { user, accessToken, refreshToken } = await authService.registerEmailVerify(req.body)

  setAuthCookies(res, accessToken, refreshToken);

  response(res, {
    status: 200,
    success: true,
    message: 'user register successful',
    data: {
      user,
    }
  });

});


const reSendOtp = catchAsync(async(req:Request, res:Response, next:NextFunction)=>{
  await authService.reSendOtp(req.body.email)

  response(res, {
    status: 200,
    success: true,
    message: 'ReSend Register otp plz check your email',
    data: null
  });
})


const userLogin = catchAsync(async (req:Request,res:Response, next:NextFunction) => {
  const { accessToken, refreshToken } = await authService.userLogin(req.body)

  setAuthCookies(res, accessToken, refreshToken);

  response(res, {
    status: 200,
    success: true,
    message: 'user login successful',
    data: null,
  });

})


const logOut = catchAsync(async (req:Request, res:Response, next:NextFunction) => {

  await Promise.all([
    jwtToken.revokeToken(req.cookies?.accessToken),
    jwtToken.revokeToken(req.cookies?.refreshToken),
  ]);

  res.clearCookie('accessToken', authCookieOptions());
  res.clearCookie('refreshToken', authCookieOptions());

  response(res, {
    status: 200,
    success: true,
    message: 'LogOut successful',

  });


})


const refresh = catchAsync(async (req: Request, res: Response) => {
  const { accessToken, refreshToken } = await authService.refreshSession(
    req.cookies?.refreshToken,
  );

  setAuthCookies(res, accessToken, refreshToken);

  response(res, {
    status: 200,
    success: true,
    message: 'session refreshed',
    data: null,
  });
});

const myProfile = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.user?.userId
  const profile = await authService.myProfile(userId as string)

   response(res, {
     status: 200,
     success: true,
     message: 'profile  retrieve successfully',
     data:profile
   });
  
})


export const authController = {
  userRegister,
  userLogin,
  logOut,
  refresh,
  myProfile,
  registerEmailVerify,
  reSendOtp
}
