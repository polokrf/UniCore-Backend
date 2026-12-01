import catchAsync from '../../utils/catchAsync';
import response from '../../utils/clientResponse';
import { adminService } from './admin.service';

const getAllUsers = catchAsync(async (req, res) => {
  const query=req.query
  const result = await adminService.getAllUsers(query);

  response(res, {
    status: 200,
    success: true,
    message: 'Users retrieved successfully',
    data: result,
  });
});

const getAllTeacher = catchAsync(async (req, res) => {
  const result = await adminService.getAllTeacher(req.query);

  response(res, {
    status: 200,
    success: true,
    message: 'Teachers retrieved successfully',
    data: result,
  });
});

const getSingleTeacher = catchAsync(async (req, res) => {
  const result = await adminService.getSingleTeacher(req.params.id as string);

  response(res, {
    status: 200,
    success: true,
    message: 'Teacher retrieved successfully',
    data: result,
  });
});

const getAllStudent = catchAsync(async (req, res) => {
  const result = await adminService.getAllStudent(req.query);

  response(res, {
    status: 200,
    success: true,
    message: 'Students retrieved successfully',
    data: result,
  });
});

const getAllEnrolment = catchAsync(async (req, res) => {
  const result = await adminService.getAllEnrolment(req.query);

  response(res, {
    status: 200,
    success: true,
    message: 'Enrollments retrieved successfully',
    data: result,
  });
});

const getAllResult = catchAsync(async (req, res) => {
  const result = await adminService.getAllResult(req.query);

  response(res, {
    status: 200,
    success: true,
    message: 'Results retrieved successfully',
    data: result,
  });
});

const getDashboardStats = catchAsync(async (_req, res) => {
  const result = await adminService.getDashboardStats();

  response(res, {
    status: 200,
    success: true,
    message: 'Dashboard stats retrieved successfully',
    data: result,
  });
});

const updateTeacherStatus = catchAsync(async (req, res) => {
  const { id } = req.params;

  const result = await adminService.updateTeacherStatus(
    id as string,
    req.body.status,
  );

  response(res, {
    status: 200,
    success: true,
    message: 'Teacher status updated successfully',
    data: result,
  });
});

const updateStudentStatus = catchAsync(async (req, res) => {
  const { id } = req.params;

  const result = await adminService.updateStudentStatus(
    id as string,
    req.body.status,
  );

  response(res, {
    status: 200,
    success: true,
    message: 'Student status updated successfully',
    data: result,
  });
});

const reconcilePaymentAttempt = catchAsync(async (req, res) => {
  const result = await adminService.reconcilePaymentAttempt({
    attemptId: req.body.attemptId,
    paymentID: req.body.paymentID,
  });

  response(res, {
    status: 200,
    success: true,
    message: 'Payment attempt reconciled successfully',
    data: result,
  });
});

export const adminController = {
  getAllUsers,
  getAllTeacher,
  getSingleTeacher,
  getAllStudent,
  getAllEnrolment,
  getAllResult,
  getDashboardStats,
  updateTeacherStatus,
  updateStudentStatus,
  reconcilePaymentAttempt,
};