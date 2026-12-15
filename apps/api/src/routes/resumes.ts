import { Router, type Response } from 'express';
import { env } from '../config/env';
import { paramId } from '../utils/params';
import { asyncHandler } from '../middleware/error-handler';
import { requireOwnership } from '../middleware/ownership';
import { resumeUpload } from '../middleware/upload';
import { ok } from '../utils/response';
import { resumeService, type ResumeFileContent } from '../services/resume.service';
import { ValidationError } from '../utils/errors';

const router: Router = Router();

/** Build a Content-Disposition value with an ASCII fallback and a UTF-8 filename. */
function contentDisposition(type: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function sendPdf(res: Response, file: ResumeFileContent, disposition: 'inline' | 'attachment'): void {
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Length', String(file.buffer.length));
  res.setHeader('Content-Disposition', contentDisposition(disposition, file.fileName));
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(file.buffer);
}

/**
 * GET /api/v1/resumes
 * List all active (non-archived) resumes for the authenticated user.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const resumes = await resumeService.list(req.user!.id);
    res.json(ok(resumes));
  }),
);

/**
 * GET /api/v1/resumes/default
 * Get the active default resume for the authenticated user.
 */
router.get(
  '/default',
  asyncHandler(async (req, res) => {
    const resume = await resumeService.getDefault(req.user!.id);
    res.json(ok(resume));
  }),
);

/**
 * GET /api/v1/resumes/:id
 * Get a single resume by id. Returns 404 if it doesn't belong to the user.
 */
router.get(
  '/:id',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const resume = await resumeService.getById(paramId(req.params.id), req.user!.id);
    res.json(ok(resume));
  }),
);

/**
 * GET /api/v1/resumes/:id/version-history
 * Return all versions (including archived) in the version chain.
 */
router.get(
  '/:id/version-history',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const history = await resumeService.getVersionHistory(req.user!.id, paramId(req.params.id));
    res.json(ok(history));
  }),
);

/**
 * GET /api/v1/resumes/:id/preview
 * Stream the PDF inline. The web app shows it in an iframe on another origin, so
 * framing is allowed for the configured web origins only, on this response only.
 */
router.get(
  '/:id/preview',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const file = await resumeService.getFile(paramId(req.params.id), req.user!.id);
    res.removeHeader('X-Frame-Options');
    res.setHeader(
      'Content-Security-Policy',
      `frame-ancestors 'self' ${env.CORS_ORIGIN.join(' ')}`,
    );
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    sendPdf(res, file, 'inline');
  }),
);

/**
 * POST /api/v1/resumes
 * Upload a new resume. Multipart/form-data with a 'file' field (PDF).
 * Optional body fields: name (string), isDefault (boolean string).
 */
router.post(
  '/',
  resumeUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ValidationError('PDF file is required');
    const name =
      (req.body.name as string | undefined)?.trim() ||
      req.file.originalname.replace(/\.pdf$/i, '');
    const isDefault = req.body.isDefault === 'true' || req.body.isDefault === true;
    const resume = await resumeService.upload(req.user!.id, req.file, name, isDefault);
    res.status(201).json(ok(resume));
  }),
);

/**
 * POST /api/v1/resumes/:id/replace
 * Replace an existing resume with a new version.
 * Archives the old version and creates a new child in the version chain.
 */
router.post(
  '/:id/replace',
  requireOwnership('resume'),
  resumeUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new ValidationError('PDF file is required');
    const name = (req.body.name as string | undefined)?.trim();
    const resume = await resumeService.replace(
      req.user!.id,
      paramId(req.params.id),
      req.file,
      name,
    );
    res.status(201).json(ok(resume));
  }),
);

/**
 * PATCH /api/v1/resumes/:id/set-default
 * Promote this resume to the user's default. Clears the flag on all others.
 */
router.patch(
  '/:id/set-default',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const resume = await resumeService.setDefault(paramId(req.params.id), req.user!.id);
    res.json(ok(resume));
  }),
);

/**
 * PATCH /api/v1/resumes/:id/archive
 * Soft-delete a resume. Preserves the physical file for historical email references.
 */
router.patch(
  '/:id/archive',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const resume = await resumeService.archive(paramId(req.params.id), req.user!.id);
    res.json(ok(resume));
  }),
);

/**
 * GET /api/v1/resumes/:id/download
 * Stream the PDF as a file download.
 */
router.get(
  '/:id/download',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const file = await resumeService.getFile(paramId(req.params.id), req.user!.id);
    sendPdf(res, file, 'attachment');
  }),
);

/**
 * DELETE /api/v1/resumes/:id
 * Archives when historically referenced; otherwise hard-deletes row and file.
 */
router.delete(
  '/:id',
  requireOwnership('resume'),
  asyncHandler(async (req, res) => {
    const result = await resumeService.delete(paramId(req.params.id), req.user!.id);
    res.json(ok(result));
  }),
);

export const resumesRouter = router;
