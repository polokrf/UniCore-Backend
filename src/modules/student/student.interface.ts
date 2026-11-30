import { Gender } from '../../../generated/prisma/enums';

export interface IStudent {
  departmentId: string;
  batch: number;
  phone: string;
  dateOfBirth: string;
  gender: Gender;
  address: string;
}


export interface IUpdateProfile{
  phone?:string,
  address?: string,
}