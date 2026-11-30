import type { AgentEvent } from '@/types';
import { useAuthStore } from '@/stores/auth.store';

type EventHandler = (event: AgentEvent) => void;

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:4000';
const MAX_RECONNECT_DELAY = 30000;

class WebSocketManager {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<EventHandler>>();
  private token: string | null = null;
  private reconnectDelay = 1000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manualClose = false;

  connect(token: string): void {
    this.token = token;
    this.manualClose = false;
    this.clearReconnectTimer();
    // Drop any previous socket first so a repeat connect() can't leave two open.
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.close();
    }
    this.openConnection();
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.reconnectDelay = 1000;
  }

  subscribe(event: string, handler: EventHandler): void {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event)!.add(handler);
  }

  unsubscribe(event: string, handler: EventHandler): void {
    this.handlers.get(event)?.delete(handler);
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openConnection(): void {
    try {
      const ws = new WebSocket(`${WS_URL}/ws/realtime`);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.reconnectDelay = 1000;
        const liveToken = useAuthStore.getState().token ?? this.token;
        if (liveToken) {
          this.token = liveToken;
          ws.send(JSON.stringify({ type: 'auth', token: liveToken }));
        }
        this.dispatchInternal('ws:connected', {});
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        try {
          const parsed = JSON.parse(event.data as string) as AgentEvent;
          this.dispatch(parsed);
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = (ev) => {
        // A replaced socket closing late must not clobber the current one or trigger a reconnect.
        if (this.ws !== ws) return;
        this.ws = null;
        this.dispatchInternal('ws:disconnected', {});
        // 4001 = server rejected our token. Reconnecting in a tight loop just
        // hammers the api (we previously generated a 5.9GB log file this way).
        // Stop until the user re-authenticates and explicitly calls connect().
        if (ev.code === 4001) {
          this.manualClose = true;
          this.dispatchInternal('ws:unauthorized', { code: 4001 });
          return;
        }
        if (!this.manualClose) {
          this.scheduleReconnect();
        }
      };

      ws.onerror = () => ws.close();
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY);
      this.openConnection();
    }, this.reconnectDelay);
  }

  private dispatch(event: AgentEvent): void {
    // dispatch to wildcard handlers
    this.handlers.get('*')?.forEach((h) => h(event));
    // dispatch to specific event handlers
    this.handlers.get(event.event)?.forEach((h) => h(event));
  }

  private dispatchInternal(eventName: string, data: Record<string, unknown>): void {
    this.handlers.get(eventName)?.forEach((h) =>
      h({ event: eventName, data, timestamp: new Date().toISOString() }),
    );
  }
}

// Singleton
export const wsManager = new WebSocketManager();
