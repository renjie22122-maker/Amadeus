import { FileScope, sameWorkspaceRoot } from './paths.js';
import { createHash } from 'node:crypto';
import type { FilePort } from '../contracts/ports.js';
import { NotStartedError } from '../foundation/errors.js';
import { inspectReviewSources } from './review-evidence.js';

type Source = { path: string; status: string; sha256?: string; truncated?: boolean };

// Grants include this digest in their exact operation scope. Keep script contents
// and dependency paths out of the approval payload, including for other profiles.
export function commandSourceBinding(sources: readonly Source[]) {
  if (!sources.length) return;
  const entries = sources.map(({ path, status, sha256, truncated }) => [
    path,
    status,
    sha256,
    !!truncated,
  ]);
  return {
    fingerprint: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    complete: sources.every(
      ({ status, sha256, truncated }) =>
        status === 'read' && !truncated && /^[a-f0-9]{64}$/.test(sha256 ?? ''),
    ),
  };
}

export async function prepareCommandReview(
  files: FilePort,
  command: { command: string; cwd: string; backend: string },
) {
  const inspect = async (snapshot?: string) => {
    if (!snapshot) return commandSourceBinding(await inspectReviewSources(files, command));
    // Preserve the original @folder index when checking the actual copied bytes.
    const roots = files.roots.map((root) =>
      sameWorkspaceRoot(root, command.cwd) ? snapshot : root,
    );
    return commandSourceBinding(
      await inspectReviewSources(new FileScope(roots), { ...command, cwd: snapshot }),
    );
  };
  const binding = await inspect();
  const expected = binding?.fingerprint;
  return {
    binding,
    async revalidate(snapshot?: string) {
      // Also notice a previously missing file or a changed package script list.
      if ((await inspect(snapshot))?.fingerprint !== expected)
        throw new NotStartedError(
          'REVIEW_SOURCE_CHANGED',
          'Command sources changed while awaiting approval. Nothing started. Inspect the current files and request a fresh review.',
        );
    },
  };
}
