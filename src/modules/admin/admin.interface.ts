
import { EnrollmentStatus,  ProfileStatus,  Role} from "../../../generated/prisma/enums";

export  interface IUser{
  search?: string;
  role?: Role;
  isActive?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}


export interface ITeacher {
  search?: string;
  status?: ProfileStatus;
  isActive?: boolean;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}


export interface IStudent {
  search?: string;
  status?: ProfileStatus;
  batch?: number;
  semester?: number;
  isActive?: boolean;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}

export interface IEnrollment {
  search?: string;
  status?: EnrollmentStatus;
  
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}


export interface IResult {
  search?: string;
  published?: string;
  sortBy?: 'createdAt' | 'marks';
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}