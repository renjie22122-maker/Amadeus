import { useCallback, useEffect, useRef, useState } from 'react';

export function useToast() {
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearToastTimer = useCallback(() => clearTimeout(toastTimer.current), []);
  useEffect(() => clearToastTimer, [clearToastTimer]);
  const scheduleToastDismissal = useCallback(() => {
    clearToastTimer();
    toastTimer.current = setTimeout(() => setToast(''), 6500);
  }, [clearToastTimer]);
  const notify = useCallback(
    (text: string) => {
      setToast(text);
      scheduleToastDismissal();
    },
    [scheduleToastDismissal],
  );
  return { toast, setToast, notify, clearToastTimer, scheduleToastDismissal };
}
