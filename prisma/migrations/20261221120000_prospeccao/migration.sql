-- CreateEnum
CREATE TYPE "ProspectStatus" AS ENUM ('PENDENTE', 'CONTATADO', 'DESCARTADO');

-- CreateTable
CREATE TABLE "Prospect" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cnpj" TEXT,
    "phone" TEXT,
    "phoneKey" TEXT,
    "contactName" TEXT,
    "email" TEXT,
    "segment" TEXT,
    "city" TEXT,
    "uf" TEXT,
    "website" TEXT,
    "status" "ProspectStatus" NOT NULL DEFAULT 'PENDENTE',
    "discardReason" TEXT,
    "leadId" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Prospect_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Prospect_status_createdAt_idx" ON "Prospect"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Prospect_phoneKey_idx" ON "Prospect"("phoneKey");
