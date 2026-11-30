-- CreateEnum
CREATE TYPE "PaymentAttemptStatus" AS ENUM ('CREATED', 'CREATE_AMBIGUOUS', 'ACTIVE', 'EXECUTE_AMBIGUOUS', 'SETTLED', 'FAILED', 'CANCELLED', 'ABANDONED');

-- CreateEnum
CREATE TYPE "PaymentAttemptResolution" AS ENUM ('CREATE', 'CALLBACK', 'EXECUTE', 'QUERY', 'MANUAL');

-- CreateTable
CREATE TABLE "payment_attempts" (
    "id" TEXT NOT NULL,
    "enrollmentId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "merchantInvoiceNumber" TEXT NOT NULL,
    "bkashPaymentId" TEXT,
    "callbackToken" TEXT NOT NULL,
    "activeEnrollmentId" TEXT,
    "status" "PaymentAttemptStatus" NOT NULL DEFAULT 'CREATED',
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "payerReference" TEXT,
    "gatewayResponse" JSONB,
    "resolution" "PaymentAttemptResolution",
    "lastQueryAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_merchantInvoiceNumber_key" ON "payment_attempts"("merchantInvoiceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_bkashPaymentId_key" ON "payment_attempts"("bkashPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_callbackToken_key" ON "payment_attempts"("callbackToken");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_activeEnrollmentId_key" ON "payment_attempts"("activeEnrollmentId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempts_enrollmentId_attemptNumber_key" ON "payment_attempts"("enrollmentId", "attemptNumber");

-- CreateIndex
CREATE INDEX "payment_attempts_status_createdAt_idx" ON "payment_attempts"("status", "createdAt");

-- CreateIndex
CREATE INDEX "payment_attempts_expiresAt_idx" ON "payment_attempts"("expiresAt");

-- AddForeignKey
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
