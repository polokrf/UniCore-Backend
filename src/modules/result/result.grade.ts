// Grades are derived from marks; the database only stores marks. Keeping this
// mapping in one place means every API surface (student, admin, result
// creation) reports the same grade and grade point for a given score.
export type ResultGrade =
  | 'A_PLUS'
  | 'A'
  | 'A_MINUS'
  | 'B_PLUS'
  | 'B'
  | 'B_MINUS'
  | 'C_PLUS'
  | 'C'
  | 'D'
  | 'F';

type GradeBand = { min: number; grade: ResultGrade; gradePoint: number };

// Standard 4.00 scale used by the university.
const BANDS: GradeBand[] = [
  { min: 80, grade: 'A_PLUS', gradePoint: 4 },
  { min: 75, grade: 'A', gradePoint: 3.75 },
  { min: 70, grade: 'A_MINUS', gradePoint: 3.5 },
  { min: 65, grade: 'B_PLUS', gradePoint: 3.25 },
  { min: 60, grade: 'B', gradePoint: 3 },
  { min: 55, grade: 'B_MINUS', gradePoint: 2.75 },
  { min: 50, grade: 'C_PLUS', gradePoint: 2.5 },
  { min: 45, grade: 'C', gradePoint: 2.25 },
  { min: 40, grade: 'D', gradePoint: 2 },
  { min: 0, grade: 'F', gradePoint: 0 },
];

export const gradeForMarks = (marks: number) => {
  const band = BANDS.find(item => marks >= item.min) ?? BANDS[BANDS.length - 1];
  return { grade: band.grade, gradePoint: band.gradePoint };
};

export const withGrade = <T extends { marks: number }>(result: T) => ({
  ...result,
  ...gradeForMarks(result.marks),
});
