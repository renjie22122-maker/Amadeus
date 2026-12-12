import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';

export function canNavigate() {
  return document.dispatchEvent(new Event('amadeus:before-navigate', { cancelable: true }));
}

export function useNavigation() {
  const [page, changePage] = useState('chat');
  const [selected, changeSelection] = useState(
    () => localStorage.getItem('agentdemo.chat') || null,
  );
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 760px)').matches);
  const [sidebar, setSidebar] = useState(() => !mobile);
  const opener = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState('');
  const navigate = useCallback(
    (target: string, id = selected, alreadyChecked = false) => {
      if ((target !== page || selected !== id) && !alreadyChecked && !canNavigate()) return false;
      if (mobile) setSidebar(false);
      changeSelection(id);
      changePage(target);
      setAnchor('');
      return true;
    },
    [page, selected, mobile],
  );
  const setPage = (value: SetStateAction<string>) =>
    navigate(typeof value === 'function' ? value(page) : value);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 760px)');
    const resize = () => {
      setMobile(query.matches);
      setSidebar(!query.matches);
    };
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  const drawerOpen = mobile && sidebar;
  useEffect(() => {
    if (!drawerOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) setSidebar(false);
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
    };
  }, [drawerOpen]);
  return {
    selected,
    page,
    navigate,
    setPage,
    sidebar,
    setSidebar,
    drawerOpen,
    opener,
    anchor,
    setAnchor,
  };
}
