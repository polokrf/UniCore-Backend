import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  EnrollmentStatus,
  PaymentAttemptResolution,
  PaymentAttemptStatus,
  PaymentStatus,
} from '../../../generated/prisma/enums';
import config from '../../config';
import { getGrantToken } from '../../lib/bkash';
import { prisma } from '../../lib/prisma';
import { RequestUser } from '../../middleWear/auth';
import { tryParseBkashDate } from '../../utils/parseBikashDate';
import { fetchJsonWithTimeout } from '../../utils/fetchJsonWithTimeout';
import { AppError } from '../../utils/AppError';
import { Prisma } from '../../../generated/prisma/client';
import type { PaymentModel } from '../../../generated/prisma/models/Payment';
import type { PaymentAttemptModel } from '../../../generated/prisma/models/PaymentAttempt';

const bkashHeaders = (token: string) => ({
  'Content-Type': 'application/json',
  Accept: 'application/json',
  authorization: `${token}`,
  'x-app-key': config.bkash_api_key,
});

/**
 * Dedicated connections for session-level advisory locks. Unlike M2's
 * transaction-scoped lock, these locks can survive bKash HTTP calls: holding a
 * Prisma transaction open across Create/Execute would risk the transaction
 * timeout. Lock/unlock stay on the same pool connection and PostgreSQL releases
 * session locks automatically if that connection dies.
 */
const callbackLockPool = new pg.Pool({
  connectionString: config.database_url,
  max: 20,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
});
const checkoutLockPool = new pg.Pool({
  connectionString: config.database_url,
  max: 20,
  idleTimeoutMillis: 10_000,
  // Slow Create calls hold a client; fail fast instead of queueing forever.
  connectionTimeoutMillis: 10_000,
});

callbackLockPool.on('error', (error: Error) => {
  console.error('bKash callback lock pool error', error.message);
});
checkoutLockPool.on('error', (error: Error) => {
  console.error('bKash checkout lock pool error', error.message);
});

const withAdvisorySessionLock = async <T>(
  pool: pg.Pool,
  lockKey: string,
  run: () => Promise<T>,
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1::text))', [lockKey]);
    return await run();
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext($1::text))', [
        lockKey,
      ]);
      client.release();
    } catch {
      // If the unlock round-trip fails the connection may still hold the
      // session lock. Returning it to the pool would leak that lock and
      // block every later caller, so destroy the connection instead and let
      // PostgreSQL release the lock when the socket closes.
      client.release(true);
    }
  }
};

/** Serialize callbacks for one payment across all gateway calls and settlement. */
const withPaymentCallbackLock = <T>(
  paymentId: string,
  run: () => Promise<T>,
): Promise<T> =>
  withAdvisorySessionLock(callbackLockPool, `unicore:callback:${paymentId}`, run);

/**
 * Serialize checkout and cancellation for one enrollment. This key is
 * deliberately distinct from M2's transaction lock so the checkout session
 * does not deadlock against its own advisory transaction lock.
 */
export const withEnrollmentCheckoutLock = <T>(
  enrollmentId: string,
  run: () => Promise<T>,
): Promise<T> =>
  withAdvisorySessionLock(
    checkoutLockPool,
    `unicore:checkout-session:${enrollmentId}`,
    run,
  );

/** Release the dedicated advisory-lock pools during graceful shutdown. */
export const closePaymentLockPools = async (): Promise<void> => {
  const pools = [
    ['callback', callbackLockPool],
    ['checkout', checkoutLockPool],
  ] as const;

  const results = await Promise.allSettled(pools.map(([, pool]) => pool.end()));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(`[payment] ${pools[index][0]} lock pool shutdown failed`, {
        errorName:
          result.reason instanceof Error ? result.reason.name : 'UnknownError',
      });
    }
  });
};


interface BkashExecuteResponse {
  statusCode?: unknown;
  transactionStatus?: unknown;
  trxID?: unknown;
  trxId?: unknown;
  paymentID?: unknown;
  paymentId?: unknown;
  merchantInvoiceNumber?: unknown;
  merchantInvoice?: unknown;
  currency?: unknown;
  amount?: unknown;
  statusMessage?: unknown;
  paymentExecuteTime?: unknown;
}

/**
 * Only the persisted fields needed to verify a gateway response. For attempts
 * created by this service the values come from the durable PaymentAttempt;
 * legacy payments without an attempt fall back to the Payment aggregate.
 */
interface BkashVerifiablePayment {
  bkashPaymentId: string | null;
  merchantInvoiceNumber: string | null;
  currency: string;
  amount: Prisma.Decimal;
}

type SettleableAttempt = Pick<
  PaymentAttemptModel,
  | 'id'
  | 'paymentId'
  | 'enrollmentId'
  | 'activeEnrollmentId'
  | 'bkashPaymentId'
  | 'merchantInvoiceNumber'
  | 'currency'
  | 'amount'
  | 'status'
>;

type BkashSettlementFailureMode = 'mark_failed' | 'leave_pending';

interface SettleBkashPaymentOptions {
  failureMode?: BkashSettlementFailureMode;
  attempt?: SettleableAttempt | null;
  source: PaymentAttemptResolution;
  /** Only used by protected manual reconciliation of a CREATE_AMBIGUOUS attempt. */
  bindPaymentId?: string | null;
}

const SETTLEABLE_ATTEMPT_STATUSES: PaymentAttemptStatus[] = [
  PaymentAttemptStatus.CREATED,
  PaymentAttemptStatus.ACTIVE,
  PaymentAttemptStatus.CREATE_AMBIGUOUS,
  PaymentAttemptStatus.EXECUTE_AMBIGUOUS,
];

type BkashVerification =
  | { ok: true; trxID: string; paymentExecuteTime: string | undefined }
  | { ok: false };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** A transaction id must be a non-empty string. */
const isValidTrxId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;


const amountMatches = (
  gatewayAmount: unknown,
  paymentAmount: Prisma.Decimal,
): boolean => {
  if (typeof gatewayAmount !== 'string' && typeof gatewayAmount !== 'number') {
    return false;
  }
  if (typeof gatewayAmount === 'number' && !Number.isFinite(gatewayAmount)) {
    return false;
  }
  const raw =
    typeof gatewayAmount === 'number'
      ? String(gatewayAmount)
      : gatewayAmount.trim();
  if (raw.length === 0) return false;
  try {
    return new Prisma.Decimal(raw).eq(paymentAmount);
  } catch {
    return false;
  }
};

/** Verify a bKash Execute/Query response against the durable attempt fields. */
const verifyBkashExecution = (
  result: unknown,
  payment: BkashVerifiablePayment,
): BkashVerification => {
  if (!isRecord(result)) return { ok: false };
  const r: BkashExecuteResponse = result;

  // Legacy Query returns `merchantInvoice`, `paymentId` and `trxId`, while
  // Execute returns the uppercase variants. Accept both without weakening H1.
  const trxID = typeof r.trxID === 'string' ? r.trxID : r.trxId;
  const paymentID = typeof r.paymentID === 'string' ? r.paymentID : r.paymentId;
  const merchantInvoiceNumber =
    typeof r.merchantInvoiceNumber === 'string'
      ? r.merchantInvoiceNumber
      : r.merchantInvoice;

  // H1 #1 + #2 + #3
  if (r.statusCode !== '0000') return { ok: false };
  if (r.transactionStatus !== 'Completed') return { ok: false };
  if (!isValidTrxId(trxID)) return { ok: false };

  // H1 #4 paymentID matches the payment's bKash payment id
  if (typeof paymentID !== 'string') return { ok: false };
  if (paymentID !== payment.bkashPaymentId) return { ok: false };

  // H1 #5 merchantInvoiceNumber matches the payment's invoice
  if (typeof merchantInvoiceNumber !== 'string') return { ok: false };
  if (merchantInvoiceNumber !== payment.merchantInvoiceNumber) {
    return { ok: false };
  }

  // H1 #6 currency matches the payment's currency
  if (typeof r.currency !== 'string') return { ok: false };
  if (r.currency !== payment.currency) return { ok: false };

  // H1 #7 amount exactly matches the payment amount (Prisma Decimal)
  if (!amountMatches(r.amount, payment.amount)) return { ok: false };

  return {
    ok: true,
    trxID: trxID,
    paymentExecuteTime:
      typeof r.paymentExecuteTime === 'string' ? r.paymentExecuteTime : undefined,
  };
};

/** Safe gateway `statusCode` for logging (no raw gateway payload). */
const safeStatusCode = (result: unknown): string | undefined =>
  isRecord(result) && typeof result.statusCode === 'string'
    ? result.statusCode
    : undefined;


const MAX_GATEWAY_STATUS_MESSAGE_LENGTH = 200;

/** Bound gateway-supplied free text before persisting or surfacing it. */
const safeStatusMessage = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0
    ? trimmed.slice(0, MAX_GATEWAY_STATUS_MESSAGE_LENGTH)
    : undefined;
};

const sanitizeGatewayResponse = (result: unknown): Prisma.InputJsonValue => {
  if (!isRecord(result)) return {};
  const pick = (key: string): string | number | null => {
    const value = result[key];
    if (typeof value === 'string') return safeStatusMessage(value) ?? null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return null;
  };
  return {
    statusCode: pick('statusCode'),
    transactionStatus: pick('transactionStatus'),
    trxID: pick('trxID'),
    trxId: pick('trxId'),
    paymentID: pick('paymentID'),
    paymentId: pick('paymentId'),
    merchantInvoiceNumber: pick('merchantInvoiceNumber'),
    merchantInvoice: pick('merchantInvoice'),
    amount: pick('amount'),
    currency: pick('currency'),
    statusMessage: safeStatusMessage(result.statusMessage) ?? null,
  };
};

/**
 * Shared H1/H2/H3 settlement for Execute, Query and protected reconciliation.
 * Verification uses freshly re-read Payment/Enrollment and PaymentAttempt rows
 * in one transaction. Query recovery passes `leave_pending` so ambiguous or
 * mismatched responses never change Payment state.
 */
const settleBkashPayment = async (
  payment: Pick<PaymentModel, 'id' | 'enrollmentId' | 'status'>,
  result: unknown,
  options: SettleBkashPaymentOptions,
): Promise<boolean> => {
  const {
    failureMode = 'mark_failed',
    attempt,
    source,
    bindPaymentId,
  } = options;
  const sanitized = sanitizeGatewayResponse(result);

  const settlement = await prisma.$transaction(async (tx) => {
    const freshPayment = await tx.payment.findUniqueOrThrow({
      where: { id: payment.id },
    });
    const freshEnrollment = await tx.enrollment.findUniqueOrThrow({
      where: { id: freshPayment.enrollmentId },
    });

    let freshAttempt: PaymentAttemptModel | null = null;
    if (attempt) {
      freshAttempt = await tx.paymentAttempt.findUnique({
        where: { id: attempt.id },
      });

      if (
        !freshAttempt ||
        freshAttempt.paymentId !== freshPayment.id ||
        freshAttempt.enrollmentId !== freshPayment.enrollmentId
      ) {
        return { verified: false };
      }

      // Idempotent replay after a successful settlement.
      if (
        freshPayment.status === PaymentStatus.PAID &&
        freshAttempt.status === PaymentAttemptStatus.SETTLED
      ) {
        return { verified: true };
      }

      // A stale attempt can no longer bind to or mutate the aggregate Payment.
      if (
        freshAttempt.activeEnrollmentId !== freshAttempt.enrollmentId ||
        !SETTLEABLE_ATTEMPT_STATUSES.includes(freshAttempt.status)
      ) {
        return { verified: false };
      }
    }

    if (bindPaymentId && !freshAttempt) {
      return { verified: false };
    }

    let expectedPaymentId: string | null;
    if (bindPaymentId) {
      expectedPaymentId = bindPaymentId;
      // The aggregate Payment may still hold identifiers from an earlier
      // attempt; they are intentionally never cleared. Only this attempt's own
      // binding and global uniqueness constrain manual reconciliation.
      if (
        freshAttempt?.bkashPaymentId &&
        freshAttempt.bkashPaymentId !== bindPaymentId
      ) {
        return { verified: false };
      }

      // Never link an operator-supplied id that is already attached elsewhere.
      const anotherAttempt = await tx.paymentAttempt.findUnique({
        where: { bkashPaymentId: bindPaymentId },
      });
      if (anotherAttempt && anotherAttempt.id !== freshAttempt?.id) {
        return { verified: false };
      }
      const anotherPayment = await tx.payment.findUnique({
        where: { bkashPaymentId: bindPaymentId },
      });
      if (anotherPayment && anotherPayment.id !== freshPayment.id) {
        return { verified: false };
      }
    } else {
      expectedPaymentId =
        freshAttempt?.bkashPaymentId ?? freshPayment.bkashPaymentId;
    }

    const verifiable: BkashVerifiablePayment = {
      bkashPaymentId: expectedPaymentId,
      merchantInvoiceNumber:
        freshAttempt?.merchantInvoiceNumber ?? freshPayment.merchantInvoiceNumber,
      currency: freshAttempt?.currency ?? freshPayment.currency,
      amount: freshAttempt?.amount ?? freshPayment.amount,
    };

    const verification = verifyBkashExecution(result, verifiable);
    if (!verification.ok) {
      if (failureMode === 'mark_failed') {
        // H2 preserved: never downgrade PAID/REFUNDED, and never let a stale
        // attempt mark a newer Payment as FAILED.
        const failedPayment = await tx.payment.updateMany({
          where: {
            id: freshPayment.id,
            status: {
              notIn: [
                PaymentStatus.PAID,
                PaymentStatus.REFUNDED,
                PaymentStatus.CANCELLED,
              ],
            },
            ...(freshPayment.bkashPaymentId
              ? { bkashPaymentId: freshPayment.bkashPaymentId }
              : {}),
          },
          data: {
            status: PaymentStatus.FAILED,
            gatewayResponse: sanitized,
          },
        });

        if (failedPayment.count === 1 && freshAttempt) {
          await tx.paymentAttempt.updateMany({
            where: {
              id: freshAttempt.id,
              paymentId: freshPayment.id,
              activeEnrollmentId: freshAttempt.enrollmentId,
              status: { in: SETTLEABLE_ATTEMPT_STATUSES },
            },
            data: {
              status: PaymentAttemptStatus.FAILED,
              activeEnrollmentId: null,
              resolution: source,
              gatewayResponse: sanitized,
              resolvedAt: new Date(),
            },
          });
        }
      }
      return { verified: false };
    }

    // H3: a cancelled enrollment can never be confirmed or settled.
    if (freshEnrollment.status === EnrollmentStatus.CANCELLED) {
      return { verified: false };
    }

    if (
      freshPayment.status === PaymentStatus.PAID ||
      freshPayment.status === PaymentStatus.REFUNDED
    ) {
      // Already settled; don't downgrade or re-confirm (H2).
      if (
        freshAttempt &&
        freshPayment.status === PaymentStatus.PAID &&
        freshAttempt.activeEnrollmentId === freshAttempt.enrollmentId
      ) {
        await tx.paymentAttempt.updateMany({
          where: {
            id: freshAttempt.id,
            paymentId: freshPayment.id,
            activeEnrollmentId: freshAttempt.enrollmentId,
            status: { in: SETTLEABLE_ATTEMPT_STATUSES },
          },
          data: {
            status: PaymentAttemptStatus.SETTLED,
            activeEnrollmentId: null,
            bkashPaymentId: bindPaymentId ?? freshAttempt.bkashPaymentId,
            resolution: source,
            gatewayResponse: sanitized,
            resolvedAt: new Date(),
            ...(source === PaymentAttemptResolution.QUERY ||
            source === PaymentAttemptResolution.MANUAL
              ? { lastQueryAt: new Date() }
              : {}),
          },
        });
      }
      return { verified: true };
    }

    // H2 atomic claim: only ONE concurrent transaction can move this Payment
    // to PAID. Existing PAID/REFUNDED rows are never downgraded.
    const claimed = await tx.payment.updateMany({
      where: {
        id: freshPayment.id,
        status: { notIn: [PaymentStatus.PAID, PaymentStatus.REFUNDED] },
        ...(!bindPaymentId && freshPayment.bkashPaymentId
          ? { bkashPaymentId: freshPayment.bkashPaymentId }
          : {}),
      },
      data: {
        status: PaymentStatus.PAID,
        merchantInvoiceNumber: verifiable.merchantInvoiceNumber,
        bkashPaymentId: expectedPaymentId,
        bkashTrxId: verification.trxID,
        // An unusable gateway timestamp must never change settlement time.
        paidAt:
          (verification.paymentExecuteTime
            ? tryParseBkashDate(verification.paymentExecuteTime)
            : null) ?? new Date(),
        gatewayResponse: sanitized,
      },
    });

    if (claimed.count !== 1) {
      // Another callback already settled the payment; idempotent no-op.
      return { verified: true };
    }

    // Keep Payment -> PAID and Enrollment -> CONFIRMED in the same transaction.
    const confirmed = await tx.enrollment.updateMany({
      where: {
        id: freshEnrollment.id,
        status: {
          notIn: [EnrollmentStatus.CANCELLED, EnrollmentStatus.CONFIRMED],
        },
      },
      data: { status: EnrollmentStatus.CONFIRMED },
    });

    if (confirmed.count !== 1) {
      // Concurrent cancellation won the race; roll back PAID too.
      throw new Error(
        'settlement aborted: enrollment no longer eligible for confirmation',
      );
    }

    if (freshAttempt) {
      const attemptSettled = await tx.paymentAttempt.updateMany({
        where: {
          id: freshAttempt.id,
          paymentId: freshPayment.id,
          activeEnrollmentId: freshAttempt.enrollmentId,
          status: { in: SETTLEABLE_ATTEMPT_STATUSES },
        },
        data: {
          status: PaymentAttemptStatus.SETTLED,
          activeEnrollmentId: null,
          bkashPaymentId: bindPaymentId ?? freshAttempt.bkashPaymentId,
          resolution: source,
          gatewayResponse: sanitized,
          resolvedAt: new Date(),
          ...(source === PaymentAttemptResolution.QUERY ||
          source === PaymentAttemptResolution.MANUAL
            ? { lastQueryAt: new Date() }
            : {}),
        },
      });

      if (attemptSettled.count !== 1) {
        throw new Error('settlement aborted: payment attempt is no longer active');
      }
    }

    return { verified: true };
  });

  return settlement.verified;
};

/**
 * An inconclusive Query after an ambiguous Execute records that recovery state
 * on the attempt. The active slot is preserved so a later Query/reconciliation
 * can still resolve it. No Payment state is changed here.
 */
const markExecuteAmbiguous = async (attempt: SettleableAttempt): Promise<void> => {
  await prisma.paymentAttempt.updateMany({
    where: {
      id: attempt.id,
      paymentId: attempt.paymentId,
      activeEnrollmentId: attempt.enrollmentId,
      status: { in: SETTLEABLE_ATTEMPT_STATUSES },
    },
    data: {
      status: PaymentAttemptStatus.EXECUTE_AMBIGUOUS,
      resolution: PaymentAttemptResolution.EXECUTE,
      lastQueryAt: new Date(),
    },
  });
};

interface QueryRecoveryOptions {
  payment: PaymentModel;
  attempt?: SettleableAttempt | null;
  grantToken: string;
  /** Operator-supplied id for CREATE_AMBIGUOUS manual reconciliation. */
  paymentID?: string;
  source: PaymentAttemptResolution;
  bindPaymentId?: string | null;
  markExecuteAmbiguousOnFailure?: boolean;
  /**
   * Only callback-driven recovery sets this. A Query that explicitly reports
   * the transaction as Failed/Cancelled is a definite gateway outcome, so the
   * pending claim and single active attempt slot can be released safely. Any
   * other inconclusive Query still leaves the payment PENDING.
   */
  releaseOnDefinitiveFailure?: boolean;
}

/**
 * Query the documented Legacy Query Payment endpoint using a persisted or
 * securely reconciled bKash id. Shares the timeout helper and H1/H2/H3
 * verification used by Execute. Only a fully verified Completed response can
 * settle; every ambiguous outcome leaves Payment PENDING and never retries
 * Execute or Create.
 */
const queryAndSettleBkashPayment = async ({
  payment,
  attempt,
  grantToken,
  paymentID,
  source,
  bindPaymentId,
  markExecuteAmbiguousOnFailure = false,
  releaseOnDefinitiveFailure = false,
}: QueryRecoveryOptions): Promise<boolean> => {
  const rawPaymentId =
    paymentID ?? attempt?.bkashPaymentId ?? payment.bkashPaymentId;
  const persistedPaymentId =
    typeof rawPaymentId === 'string' ? rawPaymentId.trim() : '';

  if (!persistedPaymentId) {
    if (attempt && markExecuteAmbiguousOnFailure) {
      await markExecuteAmbiguous(attempt);
    }
    return false;
  }

  if (attempt) {
    await prisma.paymentAttempt.updateMany({
      where: {
        id: attempt.id,
        paymentId: attempt.paymentId,
        activeEnrollmentId: attempt.enrollmentId,
        status: { in: SETTLEABLE_ATTEMPT_STATUSES },
      },
      data: { lastQueryAt: new Date() },
    });
  }

  const queryOutcome = await fetchJsonWithTimeout(
    `${config.bkash_base_url}/tokenized/checkout/payment/status`,
    {
      method: 'POST',
      headers: bkashHeaders(grantToken),
      body: JSON.stringify({
        paymentID: persistedPaymentId,
      }),
    },
    { operation: 'bkash.payment.query' },
  );

  // Non-OK transport/HTTP outcomes leave the PENDING claim untouched.
  if (queryOutcome.kind !== 'ok') {
    if (attempt && markExecuteAmbiguousOnFailure) {
      await markExecuteAmbiguous(attempt);
    }
    return false;
  }

  const settled = await settleBkashPayment(payment, queryOutcome.data, {
    failureMode:
      releaseOnDefinitiveFailure &&
      hasDefinitiveTransactionFailure(queryOutcome.data)
        ? 'mark_failed'
        : 'leave_pending',
    attempt,
    source,
    bindPaymentId,
  });

  if (!settled && attempt && markExecuteAmbiguousOnFailure) {
    await markExecuteAmbiguous(attempt);
  }
  return settled;
};

const hasExplicitGatewayFailure = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  const statusCode = value.statusCode;
  if (
    typeof statusCode === 'string' &&
    statusCode.trim().length > 0 &&
    statusCode !== '0000'
  ) {
    return true;
  }
  return (
    typeof value.transactionStatus === 'string' &&
    ['Failed', 'Cancelled', 'Canceled'].includes(value.transactionStatus)
  );
};

/**
 * A Query response can describe the payment itself via `transactionStatus`.
 * Only an explicit Failed/Cancelled value is a definite outcome; a non-`0000`
 * status code on Query usually means the query call failed and must stay
 * ambiguous. This is intentionally narrower than `hasExplicitGatewayFailure`,
 * which also governs Execute/Create rejection.
 */
const hasDefinitiveTransactionFailure = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  return (
    typeof value.transactionStatus === 'string' &&
    ['Failed', 'Cancelled', 'Canceled'].includes(value.transactionStatus)
  );
};

/**
 * Finalize a successful Create reply atomically: the durable attempt becomes
 * ACTIVE and the aggregate Payment receives only this attempt's identifiers.
 * Previous attempts keep their own identifiers and full history.
 */
type CreateFinalization = 'active' | 'inactive';

const finalizeSuccessfulCreate = async (params: {
  attemptId: string;
  paymentId: string;
  bkashPaymentId: string;
  merchantInvoiceNumber: string;
  result: unknown;
}): Promise<CreateFinalization> => {
  const sanitized = sanitizeGatewayResponse(params.result);
  return prisma.$transaction(async (tx) => {
    const attempt = await tx.paymentAttempt.findUnique({
      where: { id: params.attemptId },
    });

    if (
      !attempt ||
      attempt.status !== PaymentAttemptStatus.CREATED ||
      attempt.activeEnrollmentId !== attempt.enrollmentId ||
      attempt.paymentId !== params.paymentId ||
      attempt.merchantInvoiceNumber !== params.merchantInvoiceNumber
    ) {
      return 'inactive';
    }

    // A gateway id already bound elsewhere cannot be linked to this attempt.
    // It is a local conflict, not an ambiguous gateway outcome: fail this
    // attempt and release the PENDING claim so the student can retry cleanly.
    // The other attempt/payment is never modified.
    const anotherAttempt = await tx.paymentAttempt.findUnique({
      where: { bkashPaymentId: params.bkashPaymentId },
    });
    const anotherPayment = await tx.payment.findUnique({
      where: { bkashPaymentId: params.bkashPaymentId },
    });
    if (
      (anotherAttempt && anotherAttempt.id !== attempt.id) ||
      (anotherPayment && anotherPayment.id !== params.paymentId)
    ) {
      await tx.payment.updateMany({
        where: { id: params.paymentId, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.FAILED, gatewayResponse: sanitized },
      });
      await tx.paymentAttempt.updateMany({
        where: {
          id: attempt.id,
          status: PaymentAttemptStatus.CREATED,
          activeEnrollmentId: attempt.enrollmentId,
        },
        data: {
          status: PaymentAttemptStatus.FAILED,
          activeEnrollmentId: null,
          resolution: PaymentAttemptResolution.CREATE,
          gatewayResponse: sanitized,
          resolvedAt: new Date(),
        },
      });
      return 'inactive';
    }

    const claimed = await tx.payment.updateMany({
      where: {
        id: params.paymentId,
        enrollmentId: attempt.enrollmentId,
        status: PaymentStatus.PENDING,
      },
      data: {
        merchantInvoiceNumber: params.merchantInvoiceNumber,
        bkashPaymentId: params.bkashPaymentId,
        gatewayResponse: sanitized,
      },
    });
    if (claimed.count !== 1) {
      // Payment moved concurrently (an older callback/cancellation won). This
      // attempt was never bound, so abandon it instead of leaving a stale
      // active slot or an unrecoverable ambiguous marker.
      await tx.paymentAttempt.updateMany({
        where: {
          id: attempt.id,
          status: PaymentAttemptStatus.CREATED,
          activeEnrollmentId: attempt.enrollmentId,
        },
        data: {
          status: PaymentAttemptStatus.ABANDONED,
          activeEnrollmentId: null,
          resolution: PaymentAttemptResolution.CREATE,
          gatewayResponse: sanitized,
          resolvedAt: new Date(),
        },
      });
      return 'inactive';
    }

    const activated = await tx.paymentAttempt.updateMany({
      where: {
        id: attempt.id,
        status: PaymentAttemptStatus.CREATED,
        activeEnrollmentId: attempt.enrollmentId,
      },
      data: {
        status: PaymentAttemptStatus.ACTIVE,
        bkashPaymentId: params.bkashPaymentId,
        resolution: PaymentAttemptResolution.CREATE,
        gatewayResponse: sanitized,
      },
    });
    if (activated.count !== 1) {
      // Roll back the aggregate Payment write if activation lost a race.
      throw new Error('create finalization aborted: attempt is no longer active');
    }
    return 'active';
  });
};

/** An explicit Create rejection is the only definite pre-gateway failure. */
const finalizeFailedCreate = async (params: {
  attemptId: string;
  paymentId: string;
  result: unknown;
}): Promise<boolean> => {
  const sanitized = sanitizeGatewayResponse(params.result);
  return prisma.$transaction(async (tx) => {
    const attempt = await tx.paymentAttempt.findUnique({
      where: { id: params.attemptId },
    });
    if (
      !attempt ||
      attempt.status !== PaymentAttemptStatus.CREATED ||
      attempt.activeEnrollmentId !== attempt.enrollmentId ||
      attempt.paymentId !== params.paymentId
    ) {
      return false;
    }

    const failedPayment = await tx.payment.updateMany({
      where: {
        id: params.paymentId,
        status: PaymentStatus.PENDING,
      },
      data: { status: PaymentStatus.FAILED, gatewayResponse: sanitized },
    });
    if (failedPayment.count !== 1) return false;

    const failedAttempt = await tx.paymentAttempt.updateMany({
      where: {
        id: attempt.id,
        status: PaymentAttemptStatus.CREATED,
        activeEnrollmentId: attempt.enrollmentId,
      },
      data: {
        status: PaymentAttemptStatus.FAILED,
        activeEnrollmentId: null,
        resolution: PaymentAttemptResolution.CREATE,
        gatewayResponse: sanitized,
        resolvedAt: new Date(),
      },
    });
    return failedAttempt.count === 1;
  });
};

/** Ambiguous Create keeps PENDING and preserves the active attempt slot. */
const markCreateAmbiguous = async (params: {
  attemptId: string;
  result: unknown;
}): Promise<boolean> => {
  const attempt = await prisma.paymentAttempt.findUnique({
    where: { id: params.attemptId },
  });
  if (
    !attempt ||
    attempt.status !== PaymentAttemptStatus.CREATED ||
    attempt.activeEnrollmentId !== attempt.enrollmentId
  ) {
    return false;
  }

  const updated = await prisma.paymentAttempt.updateMany({
    where: {
      id: attempt.id,
      status: PaymentAttemptStatus.CREATED,
      activeEnrollmentId: attempt.enrollmentId,
    },
    data: {
      status: PaymentAttemptStatus.CREATE_AMBIGUOUS,
      ...(isRecord(params.result)
        ? { gatewayResponse: sanitizeGatewayResponse(params.result) }
        : {}),
    },
  });
  return updated.count === 1;
};

const checkoutPayment = async (id: string, user: RequestUser) => {
  // Fetch the token before taking an advisory lock; a slow token exchange must
  // not occupy a lock-pool client.
  const grantToken = await getGrantToken();
  if (!grantToken) {
    throw new AppError(500, 'grnat token is not found');
  }

  return withEnrollmentCheckoutLock(id, async () => {
  // Durable identity for this checkout attempt. Generated before the M2
  // transaction so the attempt can be persisted before bKash Create is called.
  const merchantInvoiceNumber = `UNI-${randomUUID()}`;
  const callbackToken = randomUUID();

  // One payment row per enrollment. A new attempt reuses that row, while each
  // checkout gets its own durable PaymentAttempt. M1 + M2 remain in force:
  // PENDING/PAID/REFUNDED are rejected, and identifiers/gateway data from an
  // earlier attempt are not cleared by the new PENDING claim.
  const checkoutClaim = await prisma.$transaction(async (tx) => {
    // M2: PostgreSQL advisory transaction lock keyed by enrollmentId. Held until
    // this transaction commits; concurrent checkout requests for the same
    // enrollment block, then re-evaluate all eligibility below.
    await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext(${`unicore:checkout:${id}`}::text))) AS lock`;

    // Re-read inside the lock; never trust data read before the transaction.
    const currentEnrollment = await tx.enrollment.findUniqueOrThrow({
      where: { id },
      include: { student: true, courseOffering: true },
    });

    if (currentEnrollment.student.userId !== user.userId) {
      throw new AppError(403, 'forbidden access: this enrollment is not yours');
    }
    if (currentEnrollment.status === EnrollmentStatus.CANCELLED) {
      throw new AppError(409, 'this enrollment is cancelled');
    }
    if (currentEnrollment.status === EnrollmentStatus.CONFIRMED) {
      throw new AppError(409, 'this enrollment is already paid');
    }

    const claimedAmount = currentEnrollment.courseOffering.fee;
    if (claimedAmount === null) {
      throw new AppError(409, 'this courseOffering has no fee');
    }

    const current = await tx.payment.findUnique({
      where: { enrollmentId: id },
    });

    if (current?.status === PaymentStatus.PENDING) {
      throw new AppError(
        409,
        'a payment for this enrollment is already pending; complete or wait for it before starting a new checkout',
      );
    }
    if (
      current?.status === PaymentStatus.PAID ||
      current?.status === PaymentStatus.REFUNDED
    ) {
      throw new AppError(409, 'this payment cannot be retried right now');
    }

    const attemptAggregate = await tx.paymentAttempt.aggregate({
      where: { enrollmentId: id },
      _max: { attemptNumber: true },
    });
    const attemptNumber = (attemptAggregate._max.attemptNumber ?? 0) + 1;

    // Release the single-active-slot for a prior unresolved attempt without
    // clearing that attempt's identifiers, status history or gateway response.
    await tx.paymentAttempt.updateMany({
      where: {
        enrollmentId: id,
        activeEnrollmentId: id,
        status: { in: SETTLEABLE_ATTEMPT_STATUSES },
      },
      data: {
        activeEnrollmentId: null,
        status: PaymentAttemptStatus.ABANDONED,
      },
    });

    // Atomic conditional claim. The pre-read above is only an optimization:
    // a callback can still settle this Payment while this transaction waits.
    // The conditional update prevents ever downgrading PAID/REFUNDED/PENDING.
    let claimId: string;
    if (current) {
      const claimed = await tx.payment.updateMany({
        where: {
          id: current.id,
          status: {
            in: [
              PaymentStatus.UNPAID,
              PaymentStatus.FAILED,
              PaymentStatus.CANCELLED,
            ],
          },
        },
        data: {
          status: PaymentStatus.PENDING,
          amount: claimedAmount,
          currency: 'BDT',
          payerReference: user.email,
        },
      });
      if (claimed.count !== 1) {
        throw new AppError(409, 'payment status changed; please retry checkout');
      }
      claimId = current.id;
    } else {
      try {
        const created = await tx.payment.create({
          data: {
            enrollmentId: id,
            status: PaymentStatus.PENDING,
            amount: claimedAmount,
            currency: 'BDT',
            payerReference: user.email,
          },
        });
        claimId = created.id;
      } catch (error) {
        // A concurrent transaction may have created the row after our read.
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          throw new AppError(409, 'payment status changed; please retry checkout');
        }
        throw error;
      }
    }

    // Persisted with the invoice/token before any bKash Create call. Payment
    // and PaymentAttempt changes commit together in this M2 transaction.
    const attempt = await tx.paymentAttempt.create({
      data: {
        enrollmentId: id,
        paymentId: claimId,
        attemptNumber,
        merchantInvoiceNumber,
        callbackToken,
        activeEnrollmentId: id,
        status: PaymentAttemptStatus.CREATED,
        amount: claimedAmount,
        currency: 'BDT',
        payerReference: user.email,
      },
    });

    return { paymentId: claimId, attemptId: attempt.id, amount: claimedAmount };
  });

  const paymentId = checkoutClaim.paymentId;
  const attemptId = checkoutClaim.attemptId;

  // bKash call happens outside any database transaction (a slow gateway
  // must not hit the transaction timeout). The invoice and callback token are
  // already durably bound to a PaymentAttempt created in the committed M2
  // transaction; no concurrent checkout can claim this enrollment as PENDING.

  const outcome = await fetchJsonWithTimeout(
    `${config.bkash_base_url}/tokenized/checkout/create`,
    {
      method: 'POST',
      headers: bkashHeaders(grantToken),
      body: JSON.stringify({
        mode: '0011',
        payerReference: user.email,
        callbackURL: `${config.call_back_url}/checkout/callback?callbackToken=${encodeURIComponent(callbackToken)}`,
        amount: `${checkoutClaim.amount}`,
        currency: 'BDT',
        intent: 'sale',
        merchantInvoiceNumber,
      }),
    },
    { operation: 'bkash.payment.create' },
  );

  const result: unknown =
    outcome.kind === 'ok' || outcome.kind === 'http' ? outcome.data : null;
  const isSuccessfulCreateResponse =
    outcome.kind === 'ok' &&
    isRecord(result) &&
    result.statusCode === '0000' &&
    typeof result.paymentID === 'string' &&
    result.paymentID.trim().length > 0;

  if (!isSuccessfulCreateResponse) {
    // An explicit non-success bKash status is the only definitive rejection.
    if (hasExplicitGatewayFailure(result)) {
      const finalized = await finalizeFailedCreate({
        attemptId,
        paymentId,
        result,
      });
      if (!finalized) {
        throw new AppError(409, 'payment attempt is no longer active');
      }
      const statusMessage = safeStatusMessage(
        isRecord(result) ? result.statusMessage : undefined,
      );
      throw new AppError(
        500,
        `bKash could not start the payment${
          statusMessage ? `: ${statusMessage}` : ''
        }`,
      );
    }

    // Timeout, network, invalid JSON, ambiguous HTTP and malformed success
    // bodies all remain recoverable. Never retry Create automatically.
    const marked = await markCreateAmbiguous({ attemptId, result });
    if (!marked) {
      throw new AppError(409, 'payment attempt is no longer active');
    }
    throw new AppError(500, 'bKash create payment outcome is unknown');
  }

  const bkashPaymentId = (result as Record<string, unknown>).paymentID as string;
  let finalized: CreateFinalization;
  try {
    finalized = await finalizeSuccessfulCreate({
      attemptId,
      paymentId,
      bkashPaymentId,
      merchantInvoiceNumber,
      result,
    });
  } catch {
    // A finalization transaction rollback is genuinely ambiguous: preserve the
    // active slot for manual reconciliation and never retry Create here.
    await markCreateAmbiguous({ attemptId, result });
    throw new AppError(500, 'bKash create payment outcome is unknown');
  }

  if (finalized === 'inactive') {
    throw new AppError(409, 'payment attempt is no longer active');
  }

  // Return only safe, necessary identifiers; never expose the raw gateway body.
  // `bkashURL` is the gateway-hosted checkout page the browser must be sent to.
  const rawBkashURL = (result as Record<string, unknown>).bkashURL;
  const bkashURL =
    typeof rawBkashURL === 'string' && /^https:\/\//i.test(rawBkashURL)
      ? rawBkashURL
      : null;

  return {
    paymentID: bkashPaymentId,
    bkashURL,
    merchantInvoiceNumber,
  };
  });
};


export interface CheckoutCallbackQuery {
  paymentID: string;
  status: 'success' | 'failure' | 'cancel';
  callbackToken?: string;
  merchantInvoiceNumber?: string;
}

type CallbackResolution =
  | { kind: 'ok'; payment: PaymentModel; attempt: SettleableAttempt | null }
  | { kind: 'not_found' }
  | { kind: 'invalid_token' }
  | { kind: 'stale' };

const buildVerifiablePayment = (
  payment: PaymentModel,
  attempt: SettleableAttempt | null,
): BkashVerifiablePayment => ({
  bkashPaymentId: attempt?.bkashPaymentId ?? payment.bkashPaymentId,
  merchantInvoiceNumber:
    attempt?.merchantInvoiceNumber ?? payment.merchantInvoiceNumber,
  currency: attempt?.currency ?? payment.currency,
  amount: attempt?.amount ?? payment.amount,
});

const callbackAttemptIsActive = (attempt: SettleableAttempt): boolean =>
  attempt.activeEnrollmentId === attempt.enrollmentId &&
  SETTLEABLE_ATTEMPT_STATUSES.includes(attempt.status);

/**
 * Resolve a callback to one durable attempt. New URLs carry a callbackToken;
 * older already-created payments without a token still resolve by the bKash
 * payment id on the aggregate Payment row. A stale token/id can never bind to
 * a newer attempt.
 */
const resolveCallbackContext = async (
  query: CheckoutCallbackQuery,
): Promise<CallbackResolution> => {
  const invoiceMatches = (attempt: SettleableAttempt): boolean =>
    !query.merchantInvoiceNumber ||
    query.merchantInvoiceNumber === attempt.merchantInvoiceNumber;

  if (query.callbackToken) {
    const attempt = await prisma.paymentAttempt.findUnique({
      where: { callbackToken: query.callbackToken },
      include: { payment: true },
    });

    if (!attempt) return { kind: 'invalid_token' };
    if (
      attempt.bkashPaymentId !== query.paymentID ||
      attempt.payment.bkashPaymentId !== query.paymentID ||
      !invoiceMatches(attempt)
    ) {
      return { kind: 'stale' };
    }
    if (
      !callbackAttemptIsActive(attempt) &&
      !(
        attempt.payment.status === PaymentStatus.PAID &&
        attempt.status === PaymentAttemptStatus.SETTLED
      )
    ) {
      return { kind: 'stale' };
    }

    return { kind: 'ok', payment: attempt.payment, attempt };
  }

  const payment = await prisma.payment.findUnique({
    where: { bkashPaymentId: query.paymentID },
  });
  if (!payment) return { kind: 'not_found' };

  // Once this payment has durable attempts, a tokenless callback must resolve
  // to one of them. The aggregate Payment intentionally keeps old identifiers,
  // so accepting it blindly could settle a stale gateway id on a newer attempt.
  const attemptCount = await prisma.paymentAttempt.count({
    where: { paymentId: payment.id },
  });
  if (attemptCount > 0) {
    const attempt = await prisma.paymentAttempt.findFirst({
      where: { paymentId: payment.id, bkashPaymentId: query.paymentID },
    });
    if (!attempt || !invoiceMatches(attempt)) return { kind: 'stale' };
    if (
      !callbackAttemptIsActive(attempt) &&
      !(
        payment.status === PaymentStatus.PAID &&
        attempt.status === PaymentAttemptStatus.SETTLED
      )
    ) {
      return { kind: 'stale' };
    }
    return { kind: 'ok', payment, attempt };
  }

  // True legacy payments created before PaymentAttempt existed still resolve by
  // the aggregate Payment's current bKash id.
  return { kind: 'ok', payment, attempt: null };
};

const checkoutCallBack = async (
  query: CheckoutCallbackQuery,
): Promise<{ redirectUrl: string }> => {
  const redirect = (path: string) => ({
    redirectUrl: `${config.app_url}/student/${path}`,
  });
  const staleRedirect = () =>
    redirect('failures?status=failure&reason=payment_attempt_mismatch');

  const resolved = await resolveCallbackContext(query);
  if (resolved.kind === 'not_found') {
    console.error('Payment record not found for bKash callback', {
      paymentId: query.paymentID,
      status: query.status,
    });
    return redirect('failures?status=failure&reason=payment_not_found');
  }
  if (resolved.kind === 'invalid_token' || resolved.kind === 'stale') {
    return staleRedirect();
  }

  const failureRedirect = () =>
    query.status === 'failure'
      ? redirect('failures?status=failure')
      : redirect('cancel?status=cancel');

  // Fetch the gateway token before taking the session lock so a slow token
  // exchange never occupies a lock-pool client. Already-settled payments do
  // not need a token; the state is revalidated under the lock below.
  let grantToken: string | null | undefined;
  if (
    resolved.payment.status !== PaymentStatus.PAID &&
    resolved.payment.status !== PaymentStatus.REFUNDED
  ) {
    // A token failure is handled under the lock after the state re-check, so a
    // replay of an already-settled callback still returns success.
    grantToken = await getGrantToken();
  }

  // The callback lock is held across all gateway calls and settlement. Every
  // callback revalidates its attempt binding after acquiring the lock.
  return withPaymentCallbackLock(resolved.payment.id, async () => {
    const currentPayment = await prisma.payment.findUnique({
      where: { id: resolved.payment.id },
    });
    if (!currentPayment) {
      console.error('Payment record not found for bKash callback', {
        paymentId: query.paymentID,
        status: query.status,
      });
      return redirect('failures?status=failure&reason=payment_not_found');
    }

    let currentAttempt: SettleableAttempt | null = null;
    if (resolved.attempt) {
      const freshAttempt = await prisma.paymentAttempt.findUnique({
        where: { id: resolved.attempt.id },
      });
      if (
        !freshAttempt ||
        freshAttempt.paymentId !== currentPayment.id ||
        freshAttempt.bkashPaymentId !== query.paymentID ||
        currentPayment.bkashPaymentId !== query.paymentID ||
        (query.merchantInvoiceNumber &&
          query.merchantInvoiceNumber !== freshAttempt.merchantInvoiceNumber)
      ) {
        return staleRedirect();
      }
      if (
        !callbackAttemptIsActive(freshAttempt) &&
        !(
          currentPayment.status === PaymentStatus.PAID &&
          freshAttempt.status === PaymentAttemptStatus.SETTLED
        )
      ) {
        return staleRedirect();
      }
      currentAttempt = freshAttempt;
    } else if (currentPayment.bkashPaymentId !== query.paymentID) {
      // Legacy callbacks are bound only to the aggregate Payment's current id.
      return staleRedirect();
    }

    // A callback that waited behind a completed one must not Execute again.
    if (currentPayment.status === PaymentStatus.PAID) {
      return redirect('success?status=success');
    }
    if (currentPayment.status === PaymentStatus.REFUNDED) {
      return failureRedirect();
    }

    // Failure/cancel parameters are untrusted. Query only; never derive a
    // FAILED/CANCELLED state from the callback itself.
    if (query.status !== 'success') {
      if (!grantToken) return failureRedirect();
      const recovered = await queryAndSettleBkashPayment({
        payment: currentPayment,
        attempt: currentAttempt,
        grantToken,
        source: PaymentAttemptResolution.QUERY,
        releaseOnDefinitiveFailure: true,
      });
      return recovered ? redirect('success?status=success') : failureRedirect();
    }

    if (!grantToken) {
      throw new AppError(500, 'bKash grant token is missing');
    }

    // An attempt already marked EXECUTE_AMBIGUOUS must be resolved by Query,
    // never by blindly repeating Execute.
    if (currentAttempt?.status === PaymentAttemptStatus.EXECUTE_AMBIGUOUS) {
      const recovered = await queryAndSettleBkashPayment({
        payment: currentPayment,
        attempt: currentAttempt,
        grantToken,
        source: PaymentAttemptResolution.QUERY,
        markExecuteAmbiguousOnFailure: true,
        releaseOnDefinitiveFailure: true,
      });
      return recovered ? redirect('success?status=success') : failureRedirect();
    }

    const executeOutcome = await fetchJsonWithTimeout(
      `${config.bkash_base_url}/tokenized/checkout/execute`,
      {
        method: 'POST',
        headers: bkashHeaders(grantToken),
        body: JSON.stringify({ paymentID: query.paymentID }),
      },
      { operation: 'bkash.payment.execute' },
    );

    const executeResult: unknown =
      executeOutcome.kind === 'ok' || executeOutcome.kind === 'http'
        ? executeOutcome.data
        : null;
    const isExecuteSuccess =
      executeOutcome.kind === 'ok' &&
      verifyBkashExecution(
        executeResult,
        buildVerifiablePayment(currentPayment, currentAttempt),
      ).ok;
    const isExecuteDefinitiveFailure = hasExplicitGatewayFailure(executeResult);
    const isAmbiguousExecuteStatus =
      executeOutcome.kind === 'http' &&
      (executeOutcome.status === 408 ||
        executeOutcome.status === 429 ||
        executeOutcome.status >= 500);

    const needsQuery =
      executeOutcome.kind === 'timeout' ||
      executeOutcome.kind === 'network' ||
      executeOutcome.kind === 'invalid_json' ||
      isAmbiguousExecuteStatus ||
      (executeOutcome.kind === 'http' && !isExecuteDefinitiveFailure) ||
      (executeOutcome.kind === 'ok' &&
        !isExecuteSuccess &&
        !isExecuteDefinitiveFailure);

    if (needsQuery) {
      if (executeOutcome.kind === 'http') {
        console.error('bKash execute request failed', {
          paymentId: query.paymentID,
          httpStatus: executeOutcome.status,
          statusCode: safeStatusCode(executeResult),
        });
      }

      const recovered = await queryAndSettleBkashPayment({
        payment: currentPayment,
        attempt: currentAttempt,
        grantToken,
        source: PaymentAttemptResolution.QUERY,
        markExecuteAmbiguousOnFailure: true,
        releaseOnDefinitiveFailure: true,
      });
      return recovered ? redirect('success?status=success') : failureRedirect();
    }

    const settled = await settleBkashPayment(currentPayment, executeResult, {
      attempt: currentAttempt,
      source: PaymentAttemptResolution.CALLBACK,
    });
    return settled ? redirect('success?status=success') : failureRedirect();
  });
};

/**
 * Protected manual reconciliation for a lost Create response. An operator may
 * supply one bKash payment id, but it is bound and settled only after Query
 * verifies it against the persisted invoice, amount, currency and enrollment.
 * CREATE_AMBIGUOUS attempts never trigger an automatic Create retry.
 */
const reconcilePaymentAttempt = async (payload: {
  attemptId: string;
  paymentID: string;
}): Promise<{
  paymentID: string;
  paymentStatus: PaymentStatus;
  attemptStatus: PaymentAttemptStatus;
  resolution: PaymentAttemptResolution;
}> => {
  const operatorPaymentId = payload.paymentID.trim();
  if (!operatorPaymentId) {
    throw new AppError(400, 'Valid paymentID is required');
  }

  const initial = await prisma.paymentAttempt.findUnique({
    where: { id: payload.attemptId },
    include: { payment: true },
  });
  if (!initial) throw new AppError(404, 'Payment attempt not found');
  if (
    initial.status !== PaymentAttemptStatus.CREATE_AMBIGUOUS &&
    initial.status !== PaymentAttemptStatus.EXECUTE_AMBIGUOUS
  ) {
    throw new AppError(409, 'payment attempt is not recoverable');
  }

  // Fetch the token before taking the callback lock; a slow token exchange
  // must not occupy the settlement lock-pool client.
  const grantToken = await getGrantToken();
  if (!grantToken) throw new AppError(500, 'bKash grant token is missing');

  // Use the same session lock as callbacks so a late legacy callback cannot
  // settle the aggregate Payment while this operator-supplied id is being
  // verified and bound.
  return withPaymentCallbackLock(initial.payment.id, async () => {
    // Re-read inside the lock; a callback that waited behind this request may
    // already have settled the payment.
    const attempt = await prisma.paymentAttempt.findUnique({
      where: { id: payload.attemptId },
      include: { payment: true },
    });
    if (!attempt) throw new AppError(404, 'Payment attempt not found');

    if (
      attempt.status !== PaymentAttemptStatus.CREATE_AMBIGUOUS &&
      attempt.status !== PaymentAttemptStatus.EXECUTE_AMBIGUOUS
    ) {
      throw new AppError(409, 'payment attempt is not recoverable');
    }
    if (!callbackAttemptIsActive(attempt)) {
      throw new AppError(409, 'payment attempt is no longer active');
    }

    const payment = attempt.payment;
    if (
      payment.status === PaymentStatus.PAID ||
      payment.status === PaymentStatus.REFUNDED
    ) {
      // This attempt did not win the settlement; release its active slot
      // instead of falsely marking it SETTLED with the operator's id.
      let attemptStatus: PaymentAttemptStatus = attempt.status;
      if (callbackAttemptIsActive(attempt)) {
        const released = await prisma.paymentAttempt.updateMany({
          where: {
            id: attempt.id,
            activeEnrollmentId: attempt.enrollmentId,
            status: { in: SETTLEABLE_ATTEMPT_STATUSES },
          },
          data: {
            status: PaymentAttemptStatus.ABANDONED,
            activeEnrollmentId: null,
            resolvedAt: new Date(),
          },
        });
        if (released.count === 1) attemptStatus = PaymentAttemptStatus.ABANDONED;
      }

      return {
        paymentID:
          attempt.bkashPaymentId ?? payment.bkashPaymentId ?? operatorPaymentId,
        paymentStatus: payment.status,
        attemptStatus,
        resolution:
          attempt.resolution ??
          (attempt.status === PaymentAttemptStatus.CREATE_AMBIGUOUS
            ? PaymentAttemptResolution.CREATE
            : PaymentAttemptResolution.EXECUTE),
      };
    }

    if (
      (attempt.status === PaymentAttemptStatus.EXECUTE_AMBIGUOUS ||
        attempt.bkashPaymentId) &&
      attempt.bkashPaymentId !== operatorPaymentId
    ) {
      throw new AppError(409, 'paymentID does not match the persisted attempt');
    }
    // The aggregate Payment may intentionally still carry an earlier attempt's
    // identifiers; only this attempt's binding and global uniqueness matter.

    const anotherAttempt = await prisma.paymentAttempt.findUnique({
      where: { bkashPaymentId: operatorPaymentId },
    });
    if (anotherAttempt && anotherAttempt.id !== attempt.id) {
      throw new AppError(409, 'bKash payment ID is already bound elsewhere');
    }
    const anotherPayment = await prisma.payment.findUnique({
      where: { bkashPaymentId: operatorPaymentId },
    });
    if (anotherPayment && anotherPayment.id !== payment.id) {
      throw new AppError(409, 'bKash payment ID is already bound elsewhere');
    }

    const needsBinding =
      attempt.status === PaymentAttemptStatus.CREATE_AMBIGUOUS &&
      !attempt.bkashPaymentId;
    const settled = await queryAndSettleBkashPayment({
      payment,
      attempt,
      paymentID: operatorPaymentId,
      grantToken,
      source: PaymentAttemptResolution.MANUAL,
      bindPaymentId: needsBinding ? operatorPaymentId : undefined,
    });

    if (!settled) {
      throw new AppError(
        409,
        'bKash query could not verify this payment; no changes were made',
      );
    }

    return {
      paymentID: operatorPaymentId,
      paymentStatus: PaymentStatus.PAID,
      attemptStatus: PaymentAttemptStatus.SETTLED,
      resolution: PaymentAttemptResolution.MANUAL,
    };
  });
};

export const paymentService = {
  checkoutPayment,
  checkoutCallBack,
  reconcilePaymentAttempt,
};
