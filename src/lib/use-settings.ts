import { useEffect, useState } from "react";
import { DEFAULT_SETTINGS, SETTINGS_KEY as KEY, loadSettings, saveSettings, type Settings } from "./settings";

/** Live settings for React pages (kept out of settings.ts so the service worker stays React-free). */
export function useSettings(): [Settings | null, (patch: Partial<Settings>) => Promise<Settings>] {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    loadSettings().then(setSettings);
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && changes[KEY]) setSettings({ ...DEFAULT_SETTINGS, ...(changes[KEY].newValue as Partial<Settings>) });
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);
  return [settings, saveSettings];
}
