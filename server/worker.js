// Cloudflare Worker + Durable Object: 우리반 라이브 경매 실시간 서버
// 방 하나 = Durable Object 하나. 접속: wss://.../ws?s=방코드
// 서버→클라: {t:'hello',now} {t:'snap',tree} {t:'d',ch:[[경로,값],..]} {t:'ack',i,...}
// 클라→서버: {op:'get'|'upd'|'cas'|'time', i, ...}  (자세한 규칙은 core.js)
import { DurableObject } from 'cloudflare:workers';
import { RoomCore } from './core.js';

const KEEP_MS = 7 * 86400000;          // 7일 동안 아무 변화가 없으면 방을 지움
const MAX_SOCKS = 150;
const OK_ORIGINS = ['https://kg4909-design.github.io'];
const originOk = o => !o || o === 'null' || OK_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
const CORS = { 'access-control-allow-origin': '*' };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return new Response('ok', { headers: CORS });
    if (url.pathname !== '/ws') return new Response('class-auction realtime ok', { headers: CORS });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    if (!originOk(req.headers.get('Origin'))) return new Response('forbidden', { status: 403 });
    const code = url.searchParams.get('s') || '';
    if (!/^[A-Za-z0-9_-]{3,16}$/.test(code)) return new Response('bad room', { status: 400 });
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
  }
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // 잠든 채로 응답(비용 절약)
    this.core = null; this.touched = 0;
    this.ctx.blockConcurrencyWhile(async () => {
      this.core = new RoomCore(await this.ctx.storage.get('tree'));
      this.touched = (await this.ctx.storage.get('touched')) || 0;
    });
  }
  async fetch() {
    if (this.ctx.getWebSockets().length >= MAX_SOCKS) return new Response('room full', { status: 503 });
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ t: 'hello', now: Date.now() }));
    server.send(JSON.stringify({ t: 'snap', tree: this.core.tree }));
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > 400000) return;
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const r = this.core.handle(msg);
    if (r.changes) {
      if (r.wiped) { await this.ctx.storage.deleteAll(); await this.ctx.storage.deleteAlarm(); this.touched = 0; }
      else {
        await this.ctx.storage.put('tree', this.core.tree);
        const n = Date.now();
        if (n - this.touched > 3600000) { this.touched = n; await this.ctx.storage.put('touched', n); await this.ctx.storage.setAlarm(n + KEEP_MS); }
      }
      const out = JSON.stringify({ t: 'd', ch: r.changes });
      for (const s of this.ctx.getWebSockets()) { try { s.send(out); } catch { } }   // 보낸 사람 포함(먼저 변경 → 그다음 확인)
    }
    try { ws.send(JSON.stringify(r.ack)); } catch { }
  }
  webSocketClose(ws, code) { try { ws.close(code && code !== 1005 && code !== 1006 ? code : 1000); } catch { } }
  webSocketError() { }
  async alarm() {
    const n = Date.now();
    if (this.touched && n - this.touched < KEEP_MS - 60000) { await this.ctx.storage.setAlarm(this.touched + KEEP_MS); return; }
    for (const s of this.ctx.getWebSockets()) { try { s.close(1000, 'expired'); } catch { } }
    await this.ctx.storage.deleteAll();
    this.core = new RoomCore({}); this.touched = 0;
  }
}
