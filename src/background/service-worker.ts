import { loadSettings, syncOriginRule } from "@/lib/settings";
import { installHost } from "./host";

// Chats run here (not in the side panel), so tasks continue when the panel closes.
installHost();

// Toolbar button (and its shortcut) opens the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") await chrome.runtime.openOptionsPage();
  await syncOriginRule((await loadSettings()).baseUrl);
});

chrome.runtime.onStartup.addListener(async () => {
  await syncOriginRule((await loadSettings()).baseUrl);
});
