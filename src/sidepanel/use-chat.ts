import { useCallback, useEffect, useRef, useState } from "react";
import type { BgToPanel, ChatSummary, ChatView, PanelToBg } from "@/shared/chat";

/**
 * Connects the panel to the background chat host. The panel only displays state;
 * tasks keep running in the background when it closes.
 */
export function useChat() {
  const [chat, setChat] = useState<ChatView | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [connected, setConnected] = useState(false);
  const port = useRef<chrome.runtime.Port | null>(null);
  const chatId = useRef<string | null>(null);

  const post = useCallback((msg: PanelToBg) => {
    try {
      port.current?.postMessage(msg);
    } catch {
      /* reconnecting */
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const connect = () => {
      if (disposed) return;
      const p = chrome.runtime.connect({ name: "panel" });
      port.current = p;
      setConnected(true);
      p.onMessage.addListener((m: BgToPanel) => {
        switch (m.type) {
          case "chat":
            chatId.current = m.chat?.id ?? null;
            setChat(m.chat);
            break;
          case "chats":
            setChats(m.chats);
            break;
          case "item":
            if (m.chatId !== chatId.current) break;
            setChat((c) => {
              if (!c) return c;
              const i = c.items.findIndex((x) => x.id === m.item.id);
              const items = i >= 0 ? c.items.map((x, j) => (j === i ? m.item : x)) : [...c.items, m.item];
              return { ...c, items };
            });
            break;
          case "meta":
            if (m.chatId !== chatId.current) break;
            setChat((c) => (c ? { ...c, ...m.patch } : c));
            break;
        }
      });
      // The service worker can restart; reconnect and re-open the same chat.
      p.onDisconnect.addListener(() => {
        setConnected(false);
        port.current = null;
        setTimeout(() => {
          connect();
          port.current?.postMessage({ type: "open", chatId: chatId.current } satisfies PanelToBg);
        }, 300);
      });
    };
    connect();
    post({ type: "open", chatId: null });
    return () => {
      disposed = true;
      port.current?.disconnect();
    };
  }, [post]);

  return { chat, chats, connected, post };
}
