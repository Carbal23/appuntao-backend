-- CreateEnum
CREATE TYPE "RefreshTokenAudience" AS ENUM ('APP', 'BACKOFFICE');

-- CreateEnum
CREATE TYPE "AdminAction" AS ENUM ('USER_SEARCHED', 'USER_VIEWED', 'USER_AUTH_EVENTS_VIEWED', 'USER_CONTACT_UPDATED', 'USER_SESSIONS_REVOKED', 'USER_DEACTIVATED', 'USER_REACTIVATED', 'USER_DELETION_SCHEDULED', 'DATA_REQUEST_CREATED', 'DATA_REQUEST_VIEWED', 'DATA_REQUEST_ASSIGNED', 'DATA_REQUEST_RESOLVED', 'DATA_REQUEST_REJECTED', 'ADMIN_ROLE_GRANTED', 'ADMIN_ROLE_REVOKED');

-- CreateEnum
CREATE TYPE "DataRequestType" AS ENUM ('ACCESS', 'RECTIFICATION', 'DELETION', 'REVOCATION', 'OTHER');

-- CreateEnum
CREATE TYPE "DataRequestStatus" AS ENUM ('PENDING_VERIFICATION', 'OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "DataRequestChannel" AS ENUM ('WEB_FORM', 'EMAIL', 'PHONE', 'OTHER');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuthLogEvent" ADD VALUE 'BACKOFFICE_LOGIN_SUCCESS';
ALTER TYPE "AuthLogEvent" ADD VALUE 'BACKOFFICE_LOGIN_FAILED';
ALTER TYPE "AuthLogEvent" ADD VALUE 'BACKOFFICE_LOGOUT';

-- AlterTable
ALTER TABLE "RefreshToken" ADD COLUMN     "audience" "RefreshTokenAudience" NOT NULL DEFAULT 'APP';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "tokensValidAfter" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "AdminAuditLog" (
    "id" TEXT NOT NULL,
    "adminId" TEXT,
    "action" "AdminAction" NOT NULL,
    "targetUserId" TEXT,
    "dataRequestId" TEXT,
    "reason" TEXT,
    "meta" JSONB,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataRequest" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "type" "DataRequestType" NOT NULL,
    "status" "DataRequestStatus" NOT NULL,
    "channel" "DataRequestChannel" NOT NULL,
    "userId" TEXT,
    "contactEmail" TEXT,
    "contactPhone" TEXT,
    "requesterName" TEXT,
    "description" TEXT,
    "identityVerification" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "codeHash" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "codeAttempts" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "assignedToId" TEXT,
    "resolution" TEXT,
    "dueAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DataRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AdminAuditLog_targetUserId_createdAt_idx" ON "AdminAuditLog"("targetUserId", "createdAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_adminId_createdAt_idx" ON "AdminAuditLog"("adminId", "createdAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_dataRequestId_idx" ON "AdminAuditLog"("dataRequestId");

-- CreateIndex
CREATE INDEX "AdminAuditLog_createdAt_idx" ON "AdminAuditLog"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DataRequest_number_key" ON "DataRequest"("number");

-- CreateIndex
CREATE INDEX "DataRequest_status_dueAt_idx" ON "DataRequest"("status", "dueAt");

-- CreateIndex
CREATE INDEX "DataRequest_userId_idx" ON "DataRequest"("userId");

-- CreateIndex
CREATE INDEX "DataRequest_contactEmail_status_idx" ON "DataRequest"("contactEmail", "status");

-- CreateIndex
CREATE INDEX "RefreshToken_userId_audience_idx" ON "RefreshToken"("userId", "audience");

-- AdminAuditLog es de solo inserción: ni un script ni un error de código
-- pueden cambiar ni borrar el historial. TRUNCATE no dispara este trigger.
CREATE FUNCTION "admin_audit_log_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AdminAuditLog es de solo inserción: no se puede %', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AdminAuditLog_append_only"
BEFORE UPDATE OR DELETE ON "AdminAuditLog"
FOR EACH ROW EXECUTE FUNCTION "admin_audit_log_append_only"();
