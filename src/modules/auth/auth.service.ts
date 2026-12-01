import config from '../../config';
import { prisma } from '../../lib/prisma';
import { ILogin, IRegister, IVerifyEmail } from './auth.interface';
import bcrypt from 'bcryptjs';
import { JwtPayload, SignOptions } from 'jsonwebtoken';
import { jwtToken } from '../../utils/jwt';
import { AppError } from '../../utils/AppError';
import redisClient from '../../lib/redis';
import path from 'path';
import ejs from 'ejs'
import transporter from '../../lib/nodemialer';
import crypto from 'crypto';

const DUMMY_PASSWORD_HASH = bcrypt.hashSync('invalid-login-attempt', 10);

interface AuthUserClaims {
  id: string;
  name: string;
  email: string;
  role: JwtPayload['role'];
}

const issueAuthTokens = (user: AuthUserClaims) => {
  const basePayload: JwtPayload = {
    userId: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  };

  const accessToken = jwtToken.singToken(
    { ...basePayload, jti: crypto.randomUUID() },
    config.access_secret,
    { expiresIn: config.access_expired } as SignOptions,
  );

  const refreshToken = jwtToken.singToken(
    { ...basePayload, jti: crypto.randomUUID() },
    config.refresh_secret,
    { expiresIn: config.refresh_expired } as SignOptions,
  );

  return { accessToken, refreshToken };
};

const userRegister = async (payload: IRegister) => {
  const { name, email, password } = payload;

  const exitsUser = await prisma.user.findUnique({
    where: {
      email,
    },
  });

  if (exitsUser && !exitsUser.isActive) {
    throw new AppError(403, 'your account has blocked');
  }

  if ( exitsUser?.isEmailVerified) {
    throw new AppError(409, 'email already verified');
  }

  const hasPassword = await bcrypt.hash(password, Number(config.password_salt));
  
  const userData = {
    name,
    email,
    password:hasPassword
  }

  const dataKey= `register-user-payload:${email}`
  const setRdisData = await redisClient.set(dataKey,JSON.stringify(userData),
    {
      expiration:{
        type:"EX",
        value:800
      }
    }
  )

  const otp = crypto.randomInt(100000,1000000)
  
  const otpKey = `verify-email-otp:${email}`;
  const setOtp = await redisClient.set(otpKey, otp, {
    expiration: {
      type: 'EX',
      value: 300,
    },
  });


  const ejsFilePath = path.join(
    process.cwd(),
    '/src/modules/Template/register.send.otp.ejs',
  );

  const html = await ejs.renderFile(ejsFilePath, {
    name,
    otp
  });

  await transporter.sendMail({
    sender: config.sender_email,
    to: email,
    subject: 'Send Register OTP',
    html: html,
  });
  
  
  

  return null
};

const registerEmailVerify = async (payload:IVerifyEmail) => {
  const { email, otp } = payload

  const exitsUser = await prisma.user.findUnique({
    where: {
      email
    }
  })

  if (exitsUser && !exitsUser.isActive) {
    throw new AppError(403, 'your account has blocked');
  }

  if ( exitsUser?.isEmailVerified) {
    throw new AppError(409, 'email already verified');
  }

  const otpKey = `verify-email-otp:${email}`;
  const redisOtp = await redisClient.get(otpKey)
  // console.log(redisOtp,'registerOtp')

  if (!redisOtp) {
    throw new AppError(400, 'otp is missing or expired')
  }

  if (redisOtp !== otp) {
    throw new AppError(400, 'this otp not match plz provide valid OTP')
  }

  await redisClient.del(otpKey)

  const userDataKey = `register-user-payload:${email}`;
  const redisPayload = await redisClient.get(userDataKey)
  if (!redisPayload) {
      throw new AppError(400, 'registration data expired plz register again')
  }

  let userPayload: IRegister;
  try {
    userPayload = JSON.parse(redisPayload);
  } catch {
    throw new AppError(400, 'invalid registration data');
  }

  const insertUser = await prisma.user.create({
    data: {
      name: userPayload.name,
      email: userPayload.email,
      password: userPayload.password,
      isEmailVerified:true

    }
  })

  await redisClient.del(userDataKey)

  const ejsFilePath = path.join(process.cwd(),'/src/modules/Template/verify.email.success.ejs', );

  const html = await ejs.renderFile(ejsFilePath, {
    name: insertUser.name,

  });

  await transporter.sendMail({
    sender: config.sender_email,
    to: email,
    subject: 'Email Verified Success',
    html: html,
  });

  const user = await prisma.user.findUniqueOrThrow({
    where: {
      email:insertUser.email
    },
    omit: {
      password:true
    }
  })

  const { accessToken, refreshToken } = issueAuthTokens(user);

  return {
    user,
    accessToken,
    refreshToken
  }
}


const reSendOtp = async(email:string)=>{

  const dataKey = `register-user-payload:${email}`;

  const userData = await redisClient.get(dataKey)
  if(!userData){
    throw new AppError(400, 'registration data expired plz register again')
  }

  let redisUserData: IRegister;
  try {
    redisUserData = JSON.parse(userData);
  } catch {
    throw new AppError(400, 'invalid registration data');
  }

  

 const otp = crypto.randomInt(100000, 1000000);

 const otpKey = `verify-email-otp:${email}`;

 const oldOtp = await redisClient.get(otpKey)

  if(oldOtp){
  await redisClient.del(otpKey)
  }


 const setOtp = await redisClient.set(otpKey, otp, {
   expiration: {
     type: 'EX',
     value: 300,
   },
 });

 const ejsFilePath = path.join(
   process.cwd(),
   '/src/modules/Template/register.send.otp.ejs',
 );

 const html = await ejs.renderFile(ejsFilePath, {
   name: redisUserData?.name,
   otp,
 });

 await transporter.sendMail({
   sender: config.sender_email,
   to: email,
   subject: 'Send Register OTP',
   html: html,
 });

 return null;
}

const userLogin = async (payload: ILogin) => {
  const { email, password } = payload;

  const user = await prisma.user.findUnique({
    where: {
      email: email,
    },
  });

  if (!user) {
    // Same response as a wrong password to avoid account enumeration.
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    throw new AppError(401, 'invalid credentials');
  }

  if (!user.isActive) {
    throw new AppError(403, 'you are blocked');
  }

  if (!user.isEmailVerified) {
    throw new AppError(403, 'you are not verified user plz verified first');
  }

  const userPassword = user.password;
  const comPassword = await bcrypt.compare(password, userPassword);

  if (!comPassword) {
    throw new AppError(401, 'invalid credentials');
  }

  return issueAuthTokens(user);
};

// Exchange a valid refresh token for a fresh pair. The old refresh token is
// revoked (rotation), so a stolen token can only be used once.
const refreshSession = async (refreshToken: string | undefined) => {
  if (!refreshToken) {
    throw new AppError(401, 'forbidden access');
  }

  const verified = jwtToken.verifyToken(refreshToken, config.refresh_secret);
  if (!verified.success) {
    throw new AppError(401, 'forbidden access');
  }

  const claims = verified.data as JwtPayload | undefined;
  if (!claims || typeof claims.userId !== 'string') {
    throw new AppError(401, 'forbidden access');
  }

  if (await jwtToken.isTokenRevoked(refreshToken)) {
    throw new AppError(401, 'forbidden access');
  }

  const user = await prisma.user.findUnique({
    where: { id: claims.userId },
  });
  if (!user || !user.isActive || !user.isEmailVerified) {
    throw new AppError(401, 'forbidden access');
  }

  await jwtToken.revokeToken(refreshToken);
  return issueAuthTokens(user);
};

const myProfile = async (userId: string) => {
  const profile = await prisma.user.findUnique({
    where: {
      id: userId,
    },
    omit: {
      password: true,
    },
    // the applicant's own application status, so the app can show
    // pending / approved / rejected after register -> apply
    include: {
      studentProfile: {
        select: {
          id: true,
          status: true,
          batch: true,
          createdAt: true,
          department: { select: { name: true, code: true } },
        },
      },
      teacherProfile: {
        select: {
          id: true,
          status: true,
          designation: true,
          rejectionReason: true,
          createdAt: true,
          department: { select: { name: true, code: true } },
        },
      },
    },
  });

  return profile;
};

export const authService = {
  userRegister,
  reSendOtp,
  registerEmailVerify,
  userLogin,
  refreshSession,
  myProfile,
};
