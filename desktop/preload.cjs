const { contextBridge, ipcRenderer } = require('electron');
// Fixed menu names and one-way commands only. Never expose IPC objects or events.
contextBridge.exposeInMainWorld(
  'amadeusDesktop',
  Object.freeze({
    platform: process.platform,
    composerEntry(key, value) {
      if (
        window !== window.top ||
        typeof key !== 'string' ||
        key.length > 168 ||
        (value != null && (typeof value !== 'string' || value.length > 1_600_000))
      )
        return { ok: false };
      return ipcRenderer.sendSync('amadeus:composer-entry', key, value);
    },
    ...(process.platform === 'win32'
      ? {
          startWindowPreview() {
            if (window !== window.top || !navigator.userActivation?.isActive || document.hidden)
              return Promise.resolve(null);
            return ipcRenderer.invoke('amadeus:window-preview');
          },
          windowFrame(id) {
            return ipcRenderer.invoke('amadeus:window-frame', id);
          },
          stopWindowPreview(id) {
            return ipcRenderer.invoke('amadeus:window-stop', id);
          },
        }
      : {}),
    setAssistantOpen(open) {
      if (
        window !== window.top ||
        typeof open !== 'boolean' ||
        document.hidden ||
        (open && !navigator.userActivation?.isActive)
      )
        return Promise.resolve(false);
      return ipcRenderer.invoke('amadeus:assistant-open', open);
    },
    showDot() {
      if (window !== window.top || !navigator.userActivation?.isActive || document.hidden)
        return Promise.resolve(false);
      return ipcRenderer.invoke('amadeus:show-dot');
    },
    setDotCollapsed(value) {
      if (window !== window.top || typeof value !== 'boolean') return Promise.resolve(false);
      return ipcRenderer.invoke('amadeus:dot-collapse', value);
    },
    dotTab(action) {
      if (
        window === window.top &&
        window.location?.search === '?surface=dot' &&
        !document.hidden &&
        ['enter', 'leave', 'drag', 'drop', 'cancel'].includes(action)
      )
        ipcRenderer.send('amadeus:dot-tab', action);
    },
    revealAttachment(id) {
      return ipcRenderer.invoke('amadeus:reveal-attachment', id);
    },
    openWritingApps() {
      return ipcRenderer.invoke('amadeus:writing-apps');
    },
    captureContext() {
      return ipcRenderer.invoke('amadeus:capture-context');
    },
    openAgent(conversationId, live) {
      if (window !== window.top || document.hidden) return;
      if (
        conversationId !== undefined &&
        (typeof conversationId !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(conversationId))
      )
        return;
      if (live === true && conversationId)
        ipcRenderer.send('amadeus:open-agent', conversationId, true);
      else ipcRenderer.send('amadeus:open-agent', conversationId);
    },
    openMenu(label) {
      if (['File', 'Edit', 'View', 'Go', 'Help'].includes(label))
        ipcRenderer.send('amadeus:menu', label);
    },
    onCommand(callback) {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, command) => {
        if (typeof command === 'string') callback(command);
      };
      ipcRenderer.on('amadeus:command', listener);
      if (window === window.top && window.location?.search === '?surface=dot')
        ipcRenderer.send('amadeus:dot-ready');
      return () => ipcRenderer.removeListener('amadeus:command', listener);
    },
  }),
);
