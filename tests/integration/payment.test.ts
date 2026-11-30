import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EnrollmentStatus,
  PaymentAttemptResolution,
  PaymentAttemptStatus,
  PaymentStatus,
  SemesterTerm,
} from '../../generated/prisma/enums';
import { api } from '../helpers/api';
import { bearer, makeAccessToken } from '../helpers/auth';
import { prisma, resetDatabase } from '../helpers/db';
import {
  createAdmin,
  createAttempt,
  createCourse,
  createDepartment,
  createEnrollment,
  createOffering,
  createPayment,
  createSemester,
  createStudent,
  uid,
} from '../helpers/factories';

const gatewayMocks = vi.hoisted(() => ({
  getGrantToken: vi.fn(),
  fetchJsonWithTimeout: vi.fn(),
}));

vi.mock('../../src/lib/bkash', () => ({
  getGrantToken: gatewayMocks.getGrantToken,
}));

vi.mock('../../src/utils/fetchJsonWithTimeout', async importOriginal => {
  const actual = await importOriginal<
    typeof import('../../src/utils/fetchJsonWithTimeout')
  >();
  return {
    ...actual,
    fetchJsonWithTimeout: gatewayMocks.fetchJsonWithTimeout,
  };
});

type Outcome = Record<string, unknown>;

const ok = (data: unknown): Outcome => ({
  kind: 'ok',
  status: 200,
  data,
  durationMs: 1,
  operation: 'test.gateway',
});

const network = (): Outcome => ({
  kind: 'network',
  durationMs: 1,
  operation: 'test.gateway',
});

const httpError = (status: number, data: unknown = null): Outcome => ({
  kind: 'http',
  status,
  data,
  invalidJson: false,
  durationMs: 1,
  operation: 'test.gateway',
});

const mockGateway = (routes: {
  create?: Outcome | (() => Outcome | Promise<Outcome>);
  execute?: Outcome | (() => Outcome | Promise<Outcome>);
  query?: Outcome | (() => Outcome | Promise<Outcome>);
}) => {
  gatewayMocks.fetchJsonWithTimeout.mockImplementation(
    async (url: string | URL) => {
      const target = String(url);
      const route = target.includes('/checkout/create')
        ? routes.create
        : target.includes('/checkout/execute')
          ? routes.execute
          : target.includes('/payment/status')
            ? routes.query
            : undefined;

      if (!route) throw new Error(`Unexpected gateway URL: ${target}`);
      return typeof route === 'function' ? route() : route;
    },
  );
};

const successExecution = (params: {
  paymentID: string;
  invoice: string;
  amount?: string;
  trxID?: string;
}) => ({
  statusCode: '0000',
  transactionStatus: 'Completed',
  trxID: params.trxID ?? uid('TRX'),
  paymentID: params.paymentID,
  merchantInvoiceNumber: params.invoice,
  currency: 'BDT',
  amount: params.amount ?? '1000.00',
  paymentExecuteTime: '2026-11-30T12:34:56:789 GMT+0600',
});

let bundleSequence = 0;

const studentBundle = async (options: { fee?: number | null } = {}) => {
  const department = await createDepartment();
  const student = await createStudent({ department });
  const course = await createCourse({ department });
  const sequence = bundleSequence++;
  const semester = await createSemester({
    term: [SemesterTerm.FALL, SemesterTerm.SPRING, SemesterTerm.SUMMER][
      sequence % 3
    ],
    year: 2020 + Math.floor(sequence / 3),
  });
  const offering = await createOffering({
    course,
    semester,
    fee: options.fee === undefined ? 1000 : options.fee,
  });
  const enrollment = await createEnrollment({ student, offering });
  return { department, student, course, semester, offering, enrollment };
};

const setupAttempt = async (options: {
  paymentStatus?: PaymentStatus;
  enrollmentStatus?: EnrollmentStatus;
  attemptStatus?: PaymentAttemptStatus;
  amount?: number;
  bkashPaymentId?: string | null;
  invoice?: string;
  callbackToken?: string;
  activeEnrollment?: boolean;
} = {}) => {
  const bundle = await studentBundle({ fee: options.amount ?? 1000 });
  if (options.enrollmentStatus) {
    await prisma.enrollment.update({
      where: { id: bundle.enrollment.id },
      data: { status: options.enrollmentStatus },
    });
  }
  const bkashPaymentId =
    options.bkashPaymentId === undefined ? uid('BK') : options.bkashPaymentId;
  const invoice = options.invoice ?? uid('UNI');
  const callbackToken = options.callbackToken ?? randomUUID();
  const payment = await createPayment({
    enrollment: bundle.enrollment,
    status: options.paymentStatus ?? PaymentStatus.PENDING,
    amount: options.amount ?? 1000,
    bkashPaymentId,
    merchantInvoiceNumber: invoice,
  });
  const attempt = await createAttempt({
    enrollment: bundle.enrollment,
    payment,
    status: options.attemptStatus ?? PaymentAttemptStatus.ACTIVE,
    bkashPaymentId,
    merchantInvoiceNumber: invoice,
    callbackToken,
    activeEnrollmentId:
      options.activeEnrollment === false ? null : bundle.enrollment.id,
    amount: options.amount ?? 1000,
  });
  return {
    ...bundle,
    payment,
    attempt,
    bkashPaymentId: bkashPaymentId as string,
    invoice,
    callbackToken,
  };
};

const checkout = (token: string, enrollmentId: string) =>
  api()
    .post('/api/payment/checkout/create')
    .set(bearer(token))
    .send({ enrollmentId });

const callback = (params: {
  paymentID: string;
  status: 'success' | 'failure' | 'cancel';
  callbackToken?: string;
  merchantInvoiceNumber?: string;
}) => {
  const query = new URLSearchParams({
    paymentID: params.paymentID,
    status: params.status,
  });
  if (params.callbackToken) query.set('callbackToken', params.callbackToken);
  if (params.merchantInvoiceNumber) {
    query.set('merchantInvoiceNumber', params.merchantInvoiceNumber);
  }
  return api().get(`/api/payment/checkout/callback?${query.toString()}`);
};

describe('bKash checkout, callback and reconciliation', () => {
  beforeEach(async () => {
    await resetDatabase();
    gatewayMocks.getGrantToken.mockReset();
    gatewayMocks.getGrantToken.mockResolvedValue('grant-token');
    gatewayMocks.fetchJsonWithTimeout.mockReset();
  });

  it('creates a durable checkout attempt and returns only safe identifiers', async () => {
    const bundle = await studentBundle();
    mockGateway({
      create: ok({
        statusCode: '0000',
        paymentID: 'BK-CHECKOUT-1',
        statusMessage: 'Successful',
      }),
    });

    const response = await checkout(
      makeAccessToken(bundle.student.user),
      bundle.enrollment.id,
    );
    expect(response.status).toBe(201);
    expect(response.body.data.paymentID).toBe('BK-CHECKOUT-1');
    expect(response.body.data.merchantInvoiceNumber).toMatch(/^UNI-/);
    expect(response.body.data).not.toHaveProperty('callbackToken');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { enrollmentId: bundle.enrollment.id },
    });
    expect(payment).toMatchObject({
      status: PaymentStatus.PENDING,
      bkashPaymentId: 'BK-CHECKOUT-1',
      merchantInvoiceNumber: response.body.data.merchantInvoiceNumber,
    });

    const attempt = await prisma.paymentAttempt.findFirstOrThrow({
      where: { paymentId: payment.id },
    });
    expect(attempt).toMatchObject({
      status: PaymentAttemptStatus.ACTIVE,
      activeEnrollmentId: bundle.enrollment.id,
      bkashPaymentId: 'BK-CHECKOUT-1',
      resolution: PaymentAttemptResolution.CREATE,
    });
    expect(attempt.callbackToken).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const call = gatewayMocks.fetchJsonWithTimeout.mock.calls[0];
    const body = JSON.parse(String((call[1] as RequestInit).body));
    expect(body).toMatchObject({
      amount: '1000',
      currency: 'BDT',
      merchantInvoiceNumber: response.body.data.merchantInvoiceNumber,
    });
    expect(body.callbackURL).toContain(attempt.callbackToken);
  });

  it('rejects checkout for another student, pending/paid/cancelled enrollments and missing fees', async () => {
    const bundle = await studentBundle();
    const other = await createStudent({ department: bundle.department });

    expect(
      (
        await checkout(makeAccessToken(other.user), bundle.enrollment.id)
      ).status,
    ).toBe(403);

    await createPayment({
      enrollment: bundle.enrollment,
      status: PaymentStatus.PENDING,
    });
    expect(
      (
        await checkout(makeAccessToken(bundle.student.user), bundle.enrollment.id)
      ).status,
    ).toBe(409);

    await prisma.payment.updateMany({
      where: { enrollmentId: bundle.enrollment.id },
      data: { status: PaymentStatus.PAID },
    });
    expect(
      (
        await checkout(makeAccessToken(bundle.student.user), bundle.enrollment.id)
      ).status,
    ).toBe(409);

    const cancelled = await studentBundle();
    await prisma.enrollment.update({
      where: { id: cancelled.enrollment.id },
      data: { status: EnrollmentStatus.CANCELLED },
    });
    expect(
      (
        await checkout(
          makeAccessToken(cancelled.student.user),
          cancelled.enrollment.id,
        )
      ).status,
    ).toBe(409);

    const noFee = await studentBundle({ fee: null });
    expect(
      (
        await checkout(makeAccessToken(noFee.student.user), noFee.enrollment.id)
      ).status,
    ).toBe(409);
  });

  it('marks an explicit gateway rejection as FAILED without an active slot', async () => {
    const bundle = await studentBundle();
    mockGateway({
      create: ok({
        statusCode: '2001',
        statusMessage: 'Insufficient balance',
      }),
    });

    const response = await checkout(
      makeAccessToken(bundle.student.user),
      bundle.enrollment.id,
    );
    expect(response.status).toBe(500);
    expect(response.body.message).toMatch(/could not start/i);

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { enrollmentId: bundle.enrollment.id },
    });
    const attempt = await prisma.paymentAttempt.findFirstOrThrow({
      where: { paymentId: payment.id },
    });
    expect(payment.status).toBe(PaymentStatus.FAILED);
    expect(attempt.status).toBe(PaymentAttemptStatus.FAILED);
    expect(attempt.activeEnrollmentId).toBeNull();
  });

  it('keeps an ambiguous create recoverable and does not allow a second checkout', async () => {
    const bundle = await studentBundle();
    mockGateway({ create: network() });

    const response = await checkout(
      makeAccessToken(bundle.student.user),
      bundle.enrollment.id,
    );
    expect(response.status).toBe(500);
    expect(response.body.message).toMatch(/unknown/i);

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { enrollmentId: bundle.enrollment.id },
    });
    const attempt = await prisma.paymentAttempt.findFirstOrThrow({
      where: { paymentId: payment.id },
    });
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(attempt.status).toBe(PaymentAttemptStatus.CREATE_AMBIGUOUS);
    expect(attempt.activeEnrollmentId).toBe(bundle.enrollment.id);

    const second = await checkout(
      makeAccessToken(bundle.student.user),
      bundle.enrollment.id,
    );
    expect(second.status).toBe(409);
  });

  it('executes a successful callback, settles atomically and is idempotent', async () => {
    const setup = await setupAttempt();
    mockGateway({
      execute: ok(
        successExecution({
          paymentID: setup.bkashPaymentId,
          invoice: setup.invoice,
          trxID: 'TRX-CALLBACK-1',
        }),
      ),
    });

    const first = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'success',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: setup.invoice,
    });
    expect(first.status).toBe(302);
    expect(first.headers.location).toContain('/student/success?status=success');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: setup.payment.id },
    });
    const enrollment = await prisma.enrollment.findUniqueOrThrow({
      where: { id: setup.enrollment.id },
    });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: setup.attempt.id },
    });
    expect(payment.status).toBe(PaymentStatus.PAID);
    expect(payment.bkashTrxId).toBe('TRX-CALLBACK-1');
    expect(enrollment.status).toBe(EnrollmentStatus.CONFIRMED);
    expect(attempt.status).toBe(PaymentAttemptStatus.SETTLED);
    expect(attempt.activeEnrollmentId).toBeNull();
    expect(attempt.resolution).toBe(PaymentAttemptResolution.CALLBACK);

    const replay = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'success',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: setup.invoice,
    });
    expect(replay.status).toBe(302);
    expect(replay.headers.location).toContain('/student/success?status=success');
    expect(gatewayMocks.fetchJsonWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('rejects stale or invalid callback tokens without changing state', async () => {
    const setup = await setupAttempt();

    const invalid = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'success',
      callbackToken: randomUUID(),
    });
    expect(invalid.status).toBe(302);
    expect(invalid.headers.location).toContain('payment_attempt_mismatch');

    const staleInvoice = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'success',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: 'WRONG-INVOICE',
    });
    expect(staleInvoice.status).toBe(302);
    expect(staleInvoice.headers.location).toContain('payment_attempt_mismatch');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: setup.payment.id },
    });
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(gatewayMocks.fetchJsonWithTimeout).not.toHaveBeenCalled();
  });

  it('uses Query recovery for a failed/cancelled callback and never trusts callback status', async () => {
    const setup = await setupAttempt();
    mockGateway({
      query: ok(
        successExecution({
          paymentID: setup.bkashPaymentId,
          invoice: setup.invoice,
          trxID: 'TRX-QUERY-1',
        }),
      ),
    });

    const response = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'failure',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: setup.invoice,
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toContain('/student/success?status=success');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: setup.payment.id },
    });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: setup.attempt.id },
    });
    expect(payment.status).toBe(PaymentStatus.PAID);
    expect(attempt.status).toBe(PaymentAttemptStatus.SETTLED);
    expect(attempt.resolution).toBe(PaymentAttemptResolution.QUERY);
  });

  it('leaves payment pending when a failed callback Query cannot verify', async () => {
    const setup = await setupAttempt();
    mockGateway({ query: network() });

    const response = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'cancel',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: setup.invoice,
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toContain('/student/cancel?status=cancel');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: setup.payment.id },
    });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: setup.attempt.id },
    });
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(attempt.status).toBe(PaymentAttemptStatus.ACTIVE);
  });

  it('releases the active slot when a failed callback Query definitively cancels', async () => {
    const setup = await setupAttempt();
    mockGateway({
      query: ok({
        statusCode: '0000',
        transactionStatus: 'Cancelled',
        paymentID: setup.bkashPaymentId,
        merchantInvoiceNumber: setup.invoice,
        currency: 'BDT',
        amount: '1000.00',
      }),
    });

    const response = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'cancel',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: setup.invoice,
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toContain('/student/cancel?status=cancel');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: setup.payment.id },
    });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: setup.attempt.id },
    });
    expect(payment.status).toBe(PaymentStatus.FAILED);
    expect(attempt.status).toBe(PaymentAttemptStatus.FAILED);
    expect(attempt.activeEnrollmentId).toBeNull();

    // The released claim lets the student start a fresh checkout instead of
    // being permanently blocked by a cancelled gateway session.
    mockGateway({
      create: ok({
        statusCode: '0000',
        paymentID: uid('BK-RETRY'),
      }),
    });
    const retry = await checkout(
      makeAccessToken(setup.student.user),
      setup.enrollment.id,
    );
    expect(retry.status).toBe(201);
  });

  it('recovers an ambiguous Execute with Query and marks EXECUTE_AMBIGUOUS if Query also fails', async () => {
    const first = await setupAttempt();
    mockGateway({
      execute: network(),
      query: ok(
        successExecution({
          paymentID: first.bkashPaymentId,
          invoice: first.invoice,
        }),
      ),
    });

    const recovered = await callback({
      paymentID: first.bkashPaymentId,
      status: 'success',
      callbackToken: first.callbackToken,
      merchantInvoiceNumber: first.invoice,
    });
    expect(recovered.status).toBe(302);
    expect(recovered.headers.location).toContain('/student/success?status=success');
    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { id: first.payment.id },
        })
      ).status,
    ).toBe(PaymentStatus.PAID);

    const second = await setupAttempt();
    mockGateway({
      execute: network(),
      query: network(),
    });

    const ambiguous = await callback({
      paymentID: second.bkashPaymentId,
      status: 'success',
      callbackToken: second.callbackToken,
      merchantInvoiceNumber: second.invoice,
    });
    expect(ambiguous.status).toBe(302);
    expect(ambiguous.headers.location).toContain('/student/cancel?status=cancel');

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: second.payment.id },
    });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: second.attempt.id },
    });
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(attempt.status).toBe(PaymentAttemptStatus.EXECUTE_AMBIGUOUS);
    expect(attempt.lastQueryAt).not.toBeNull();
  });

  it('never confirms a cancelled enrollment even when the gateway reports success', async () => {
    const setup = await setupAttempt({
      enrollmentStatus: EnrollmentStatus.CANCELLED,
    });
    mockGateway({
      execute: ok(
        successExecution({
          paymentID: setup.bkashPaymentId,
          invoice: setup.invoice,
        }),
      ),
    });

    const response = await callback({
      paymentID: setup.bkashPaymentId,
      status: 'success',
      callbackToken: setup.callbackToken,
      merchantInvoiceNumber: setup.invoice,
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toContain('/student/cancel?status=cancel');

    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { id: setup.payment.id },
        })
      ).status,
    ).toBe(PaymentStatus.PENDING);
    expect(
      (
        await prisma.enrollment.findUniqueOrThrow({
          where: { id: setup.enrollment.id },
        })
      ).status,
    ).toBe(EnrollmentStatus.CANCELLED);
  });

  it('serializes concurrent callbacks so only one Execute settles the payment', async () => {
    const setup = await setupAttempt();
    mockGateway({
      execute: async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        return ok(
          successExecution({
            paymentID: setup.bkashPaymentId,
            invoice: setup.invoice,
          }),
        );
      },
    });

    const [first, second] = await Promise.all([
      callback({
        paymentID: setup.bkashPaymentId,
        status: 'success',
        callbackToken: setup.callbackToken,
        merchantInvoiceNumber: setup.invoice,
      }),
      callback({
        paymentID: setup.bkashPaymentId,
        status: 'success',
        callbackToken: setup.callbackToken,
        merchantInvoiceNumber: setup.invoice,
      }),
    ]);

    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(first.headers.location).toContain('/student/success?status=success');
    expect(second.headers.location).toContain('/student/success?status=success');
    expect(gatewayMocks.fetchJsonWithTimeout).toHaveBeenCalledTimes(1);

    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { id: setup.payment.id },
        })
      ).status,
    ).toBe(PaymentStatus.PAID);
  });

  it('reconciles a CREATE_AMBIGUOUS attempt with an operator-supplied payment id', async () => {
    const setup = await setupAttempt({
      attemptStatus: PaymentAttemptStatus.CREATE_AMBIGUOUS,
      bkashPaymentId: null,
    });
    const admin = await createAdmin();
    mockGateway({
      query: ok(
        successExecution({
          paymentID: 'BK-OPERATOR-1',
          invoice: setup.invoice,
          trxID: 'TRX-MANUAL-1',
        }),
      ),
    });

    const response = await api()
      .post('/api/admin/payment-attempts/reconcile')
      .set(bearer(makeAccessToken(admin)))
      .send({ attemptId: setup.attempt.id, paymentID: 'BK-OPERATOR-1' });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      paymentID: 'BK-OPERATOR-1',
      paymentStatus: PaymentStatus.PAID,
      attemptStatus: PaymentAttemptStatus.SETTLED,
      resolution: PaymentAttemptResolution.MANUAL,
    });

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: setup.payment.id },
    });
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: setup.attempt.id },
    });
    expect(payment.status).toBe(PaymentStatus.PAID);
    expect(payment.bkashPaymentId).toBe('BK-OPERATOR-1');
    expect(attempt.status).toBe(PaymentAttemptStatus.SETTLED);
    expect(attempt.bkashPaymentId).toBe('BK-OPERATOR-1');
    expect(attempt.activeEnrollmentId).toBeNull();
  });

  it('rejects reconciliation for non-recoverable or unverifiable attempts', async () => {
    const active = await setupAttempt();
    const admin = await createAdmin();
    const token = makeAccessToken(admin);

    const notRecoverable = await api()
      .post('/api/admin/payment-attempts/reconcile')
      .set(bearer(token))
      .send({ attemptId: active.attempt.id, paymentID: active.bkashPaymentId });
    expect(notRecoverable.status).toBe(409);

    const ambiguous = await setupAttempt({
      attemptStatus: PaymentAttemptStatus.CREATE_AMBIGUOUS,
      bkashPaymentId: null,
    });
    mockGateway({ query: network() });
    const unverified = await api()
      .post('/api/admin/payment-attempts/reconcile')
      .set(bearer(token))
      .send({
        attemptId: ambiguous.attempt.id,
        paymentID: 'BK-UNVERIFIED',
      });
    expect(unverified.status).toBe(409);

    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { id: ambiguous.payment.id },
        })
      ).status,
    ).toBe(PaymentStatus.PENDING);

    const mismatch = await setupAttempt({
      attemptStatus: PaymentAttemptStatus.EXECUTE_AMBIGUOUS,
    });
    const wrongId = await api()
      .post('/api/admin/payment-attempts/reconcile')
      .set(bearer(token))
      .send({
        attemptId: mismatch.attempt.id,
        paymentID: 'BK-DIFFERENT',
      });
    expect(wrongId.status).toBe(409);
  });

  it('restricts reconciliation to admins', async () => {
    const setup = await setupAttempt({
      attemptStatus: PaymentAttemptStatus.CREATE_AMBIGUOUS,
    });
    const student = await createStudent();

    const response = await api()
      .post('/api/admin/payment-attempts/reconcile')
      .set(bearer(makeAccessToken(student.user)))
      .send({ attemptId: setup.attempt.id, paymentID: setup.bkashPaymentId });
    expect(response.status).toBe(403);
  });
});
