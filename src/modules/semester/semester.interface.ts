import { SemesterTerm } from '../../../generated/prisma/enums';

export interface ISemester {
  term: SemesterTerm;
  year: number;
  startDate: string;
  endDate: string;
  enrollmentOpen?: boolean;
  isCurrent?: boolean;
}
export interface ISemesterUpdate {
  term?: SemesterTerm;
  year?: number;
  startDate?: string;
  endDate?: string;
  isActive?: boolean;
  enrollmentOpen?: boolean;
}

export interface IQuery {
  search?: string | undefined;
  isActive?: string | undefined;
  page?: number;
  limit?: number;
}
