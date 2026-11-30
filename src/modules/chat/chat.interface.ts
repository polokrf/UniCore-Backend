import { Prisma } from "../../../generated/prisma/client";

export interface ISendChatMessagePayload{
  message:string,
  sessionId?:string
}





export interface IChatCourse {
  id: string;
  fee: Prisma.Decimal | null;
  section: string;
  capacity: number | null;

  semester: {
    term: string;
    startDate: Date;
    endDate: Date;
    year: number;
  };

  teacher: {
    specialization: string | null;
    qualification: string | null;
    bio: string | null;
    user: {
      name: string;
    };
  } | null;

  course: {
    code: string;
    title: string;
    description: string | null;
    department: {
      id:string;
      name: string;
      description: string | null;
    };
  };
}



export interface IChatResponse {
  sessionId:string,
  answer: string,
  courses:unknown[] 
}