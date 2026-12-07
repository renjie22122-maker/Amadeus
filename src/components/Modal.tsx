import { useLayoutEffect, useRef, type ReactNode } from 'react';

export function Modal({
  children,
  label,
  labelledBy,
  className = '',
  onDismiss,
}: {
  children: ReactNode;
  label?: string;
  labelledBy?: string;
  className?: string;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-modal="true"
      aria-label={label}
      aria-labelledby={labelledBy}
      className="modal-backdrop"
      onCancel={(e) => {
        e.preventDefault();
        onDismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div className={'modal ' + className}>{children}</div>
    </dialog>
  );
}
