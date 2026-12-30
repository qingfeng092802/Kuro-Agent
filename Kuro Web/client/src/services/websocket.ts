type Handler = (event: string, payload: Record<string, unknown>) => void;

class WebSocketService {
  private ws: WebSocket | null = null;
  private handlers = new Set<Handler>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private currentProject = "";
  private reconnectDelay = 3000;
  private readonly MAX_RECONNECT_DELAY = 30000;

  connect(projectPath: string) {
    this.currentProject = projectPath;
    this.cleanup();

    // P1-10：重连前显式关闭旧 socket 并解绑回调，防止旧 onclose 触发
    // 多余的 _disconnected / 第三次重连（StrictMode 双挂载必现）
    if (this.ws) {
      const stale = this.ws;
      stale.onopen = null;
      stale.onmessage = null;
      stale.onclose = null;
      stale.onerror = null;
      try { stale.close(); } catch { /* ignore */ }
      this.ws = null;
    }

    // Use same origin — Vite dev server proxies /ws → ws://localhost:3001
    // This avoids cross-origin, firewall, and system proxy issues.
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host = window.location.host;
    const query = projectPath ? `?project=${encodeURIComponent(projectPath)}` : "";
    const wsUrl = `${protocol}//${host}/ws/chat${query}`;

    console.debug("[WS] Connecting to", wsUrl);
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      console.debug("[WS] Connected");
      this.reconnectDelay = 3000;
      this.notify("_connected", {});
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.notify(msg.event, msg.payload);
      } catch (err) {
        console.error("[WS] Failed to parse message:", err, "raw:", ev.data);
      }
    };

    ws.onclose = (ev) => {
      // 陈旧 socket 的关闭事件不触发重连/状态广播（已被新连接取代）
      if (this.ws !== ws) return;
      console.debug("[WS] Closed", ev.code, ev.reason);
      this.notify("_disconnected", {});
      const delay = this.reconnectDelay;
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.MAX_RECONNECT_DELAY);
      console.debug(`[WS] Reconnecting in ${delay}ms`);
      this.reconnectTimer = setTimeout(() => {
        this.connect(this.currentProject);
      }, delay);
    };

    ws.onerror = (ev) => {
      console.error("[WS] Error:", ev);
    };
  }

  /** P0-2：返回是否真正发出；离线时不再静默丢弃 */
  send(action: string, payload: Record<string, unknown> = {}): boolean {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ action, payload }));
      return true;
    }
    console.warn("[WS] send() dropped — socket not open:", action);
    return false;
  }

  subscribe(handler: Handler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  disconnect() {
    this.cleanup();
    if (this.ws) {
      const ws = this.ws;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      this.ws = null;
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private notify(event: string, payload: Record<string, unknown>) {
    for (const h of this.handlers) {
      h(event, payload);
    }
  }

  private cleanup() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

export const wsService = new WebSocketService();
