// Connection to the competition server: JSON requests and a WebSocket that reconnects.

import qrcode from 'qrcode-generator';
import type { ClientMsg, ServerMsg } from '../shared/protocol';
import { LatencyMeter } from './sync-client';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, body === undefined ? undefined : {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('network');
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `HTTP ${res.status}`, res.status);
  return data;
}

export function wsUrl(path: string): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
}

export type NetStatus = 'connecting' | 'open' | 'closed' | 'failed';

/** A WebSocket that reconnects with back-off until closed on purpose. */
export class Net {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private pingTimer = 0;
  private pingId = 0;
  status: NetStatus = 'connecting';
  /** Round trips of pings (negative keys) and, from the caller, acknowledged actions. */
  readonly latency = new LatencyMeter();

  constructor(
    private url: string,
    private onMessage: (m: ServerMsg) => void,
    private onStatus: (s: NetStatus, closeCode?: number) => void,
  ) {
    // Connect after the constructor returns, so callers can store the object first.
    queueMicrotask(() => this.connect());
  }

  private connect() {
    if (this.stopped) return;
    this.setStatus('connecting');
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.latency.reset();
      this.setStatus('open');
      clearInterval(this.pingTimer);
      // Older servers ignore the id and send no pong, so no latency is shown.
      const ping = () => {
        const id = ++this.pingId;
        this.latency.begin(-id, performance.now());
        this.send({ t: 'ping', id });
      };
      ping();
      this.pingTimer = window.setInterval(ping, 25000);
    };
    ws.onmessage = (e) => {
      if (this.stopped || this.ws !== ws) return;
      try {
        const m = JSON.parse(e.data as string) as ServerMsg;
        if (m.t === 'pong') return this.latency.end(-m.id, performance.now());
        this.onMessage(m);
      } catch {
        /* ignore malformed messages */
      }
    };
    ws.onclose = (e) => {
      clearInterval(this.pingTimer);
      if (this.ws !== ws) return;
      this.setStatus('closed', e.code);
      if (this.stopped) return;
      // Give up after about a minute of failed attempts (room gone, or seat not valid).
      if (this.attempt >= 9) {
        this.stopped = true;
        this.setStatus('failed', e.code);
        return;
      }
      const delay = Math.min(10000, 500 * 2 ** this.attempt++);
      window.setTimeout(() => this.connect(), delay);
    };
  }

  private setStatus(s: NetStatus, code?: number) {
    this.status = s;
    this.onStatus(s, code);
  }

  get isOpen(): boolean {
    return !this.stopped && this.ws?.readyState === WebSocket.OPEN;
  }

  send(m: ClientMsg): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  close() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    this.ws?.close();
  }
}

/** QR code for a join link, as inline SVG. */
export function qrSvg(text: string, cell = 5): string {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: cell, margin: 2, scalable: true });
}

// Saved credentials, so a refresh or a dropped Wi-Fi connection does not lose a seat.

export interface PlayerSeat {
  /** The simulation room used by the WebSocket. */
  code: string;
  campaignCode?: string;
  playerId: string;
  token: string;
  name: string;
}

export interface HostSeat {
  code: string;
  hostKey: string;
  title: string;
}

const SEAT_KEY = 'factory-ops-seat';
export const HOST_KEY = 'factory-ops-host';

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, v: unknown) {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

export const loadSeat = () => read<PlayerSeat>(SEAT_KEY);
export const saveSeat = (s: PlayerSeat | null) => write(SEAT_KEY, s);
export const loadHost = () => read<HostSeat>(HOST_KEY);
export const saveHost = (s: HostSeat | null) => write(HOST_KEY, s);

/** Another tab may already have saved the replacement competition. */
export function forgetHost(seat: HostSeat) {
  const saved = loadHost();
  if (saved?.code === seat.code && saved.hostKey === seat.hostKey) saveHost(null);
}
