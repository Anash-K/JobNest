-- CreateEnum
CREATE TYPE "ReplyClassification" AS ENUM ('REJECTION', 'INTERVIEW', 'GENERAL');

-- AlterTable
-- Existing replies stay NULL and are classified by the next reply-sync run.
ALTER TABLE "EmailReply" ADD COLUMN "classification" "ReplyClassification";

-- CreateIndex
CREATE INDEX "EmailReply_userId_classification_idx" ON "EmailReply"("userId", "classification");
