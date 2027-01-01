import type { FastifyInstance } from 'fastify';
import type { Runtime } from '../core/runtime.js';
import { takeLabExport } from '../services/lab-export.js';
import { z } from 'zod';

export function labExportRoutes(app: FastifyInstance, runtime: Runtime) {
  // Local UI session + CSRF are enforced by the main app. No GET, remote gateway, or file path.
  app.post<{ Params: { token: string } }>('/api/lab/exports/:token', async (req, reply) => {
    const { conversationId, runId } = z
      .object({
        conversationId: z.string().min(1).max(256),
        runId: z.string().min(1).max(256),
      })
      .strict()
      .parse(req.body);
    const file = takeLabExport(
      runtime.store,
      runtime.config,
      z.string().uuid().parse(req.params.token),
      conversationId,
      runId,
    );
    return reply
      .header('Content-Disposition', 'attachment; filename="' + file.fileName + '"')
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .type('application/octet-stream')
      .send(Buffer.from(file.body, 'utf8'));
  });
}
