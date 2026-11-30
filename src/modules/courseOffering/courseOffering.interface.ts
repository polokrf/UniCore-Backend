export interface ICourseOffering {
  courseId: string;
  semesterId: string;
  section: string;
  capacity: number;
  fee: number;
  teacherId?: string;
}

export interface IUpdateOffer {
  section?: string;
  capacity?: number;
  fee?: number;
  isActive?: boolean;
}

export interface IListOfferingsQuery {
  page?: number;
  limit?: number;
}

export interface IAssignTeacher {
  teacherId: string;
}
