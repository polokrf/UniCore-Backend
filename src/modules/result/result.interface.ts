export interface IResult {
  enrollmentId: string;
  marks: number;
  published?: boolean;
}

export interface IResultUpdate {
  marks?: number;
  published?: boolean;
}
