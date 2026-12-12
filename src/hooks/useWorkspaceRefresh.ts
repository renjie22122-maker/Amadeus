import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { createRefreshQueue } from '../refresh-queue';
import { mergeState } from '../state-refresh';
import type { UiState } from '../types';

export const workspaceView = (page: string) =>
  ['knowledge', 'memory', 'memories'].includes(page) ? 'full' : 'shell';

export function useWorkspaceRefresh(page: string, notify: (message: string) => void) {
  const [state, setState] = useState<UiState | null>(null);
  const pageRef = useRef(page);
  pageRef.current = page;
  const loadedRevisions = useRef<Record<string, string | undefined>>({});
  const read = useMemo(
    () =>
      createRefreshQueue(async (view: 'full' | 'shell') => {
        const value = await api('/state?view=' + view);
        loadedRevisions.current[view] = value.viewRevision;
        setState((old) =>
          old ? mergeState(old, value) : { memories: [], documents: [], ...value },
        );
        return value;
      }),
    [],
  );
  const refresh = useCallback(() => read(workspaceView(pageRef.current)), [read]);
  useEffect(() => {
    if (workspaceView(page) === 'full') void refresh().catch((e) => notify(e.message));
  }, [page, refresh, notify]);
  return { state, setState, refresh, loadedRevisions, pageRef };
}
