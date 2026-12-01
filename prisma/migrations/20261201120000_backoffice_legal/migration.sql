-- Etapa 2 del backoffice: publicar documentos legales desde una pantalla.

-- AlterEnum
ALTER TYPE "AdminAction" ADD VALUE 'LEGAL_DOCUMENT_PUBLISHED';
ALTER TYPE "AdminAction" ADD VALUE 'LEGAL_DOCUMENT_CANCELLED';

-- AlterTable
ALTER TABLE "LegalDocument" ADD COLUMN "createdById" TEXT;
