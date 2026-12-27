const { contextBridge, ipcRenderer } = require('electron');
// Fixed menu names and one-way commands only. Never expose IPC objects or events.
contextBridge.exposeInMainWorld(
  'amadeusDesktop',
  Object.freeze({
    platform: process.platform,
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
    setDotCollapsed(value) {
      return ipcRenderer.invoke('amadeus:dot-collapse', value);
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
    openAgent() {
      ipcRenderer.send('amadeus:open-agent');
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
      return () => ipcRenderer.removeListener('amadeus:command', listener);
    },
  }),
);
