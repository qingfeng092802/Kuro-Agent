import { useEffect } from "react";
import { wsService } from "../services/websocket";
import { useChatStore } from "../stores/chatStore";
import { useUIStore } from "../stores/uiStore";
import { useAgentStore } from "../stores/agentStore";
import { createWsEventProcessor } from "./wsEventProcessor";

export function useWebSocket() {
  const projectPath = useUIStore((s) => s.projectPath);
  const setWsConnected = useUIStore((s) => s.setWsConnected);

  useEffect(() => {
    // Connect always — server defaults to process.cwd() when no project param
    wsService.connect(projectPath);

    const processor = createWsEventProcessor({
      chatStore: useChatStore,
      uiStore: {
        getState: useUIStore.getState,
        setWsConnected,
      },
      agentStore: useAgentStore,
    });

    const unsub = wsService.subscribe((event, payload) => {
      processor.handle(event, payload);
    });

    return () => {
      processor.dispose();
      unsub();
      wsService.disconnect();
    };
  }, [projectPath, setWsConnected]);
}
