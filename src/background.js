// Clicking the toolbar icon opens the side panel.
const enable = () => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e) => console.error(e));
chrome.runtime.onInstalled.addListener(enable);
chrome.runtime.onStartup.addListener(enable);
enable();
