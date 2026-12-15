-- CreateTable
-- Resume PDFs are stored in Postgres instead of external object storage.
-- Resumes uploaded before this migration have no ResumeFile row; their files lived in
-- Supabase Storage and must be re-uploaded.
CREATE TABLE "ResumeFile" (
    "resumeId" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResumeFile_pkey" PRIMARY KEY ("resumeId")
);

-- AddForeignKey
ALTER TABLE "ResumeFile" ADD CONSTRAINT "ResumeFile_resumeId_fkey" FOREIGN KEY ("resumeId") REFERENCES "Resume"("id") ON DELETE CASCADE ON UPDATE CASCADE;
