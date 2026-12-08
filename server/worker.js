// Cloudflare Worker + Durable Object: 우리반 라이브 경매 실시간 서버
// 방 하나 = Durable Object 하나. 접속: wss://.../ws?s=방코드
// 서버→클라: {t:'hello',now} {t:'snap',tree} {t:'d',ch:[[경로,값],..]} {t:'ack',i,...}
// 클라→서버: {op:'get'|'upd'|'cas'|'time'|'create'|'auth'|'bid'|'finalize', i, ...}  (권한 규칙은 core.js)
// 접속 주소의 t= 는 학생 기기 열쇠. 교사는 auth(PIN 열쇠)를 통과해야 모든 쓰기가 허용됨.
import { DurableObject } from 'cloudflare:workers';
import { RoomCore, viewChanges, view } from './core.js';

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
    const t = url.searchParams.get('t') || '';
    if (t && !/^[A-Za-z0-9_-]{8,64}$/.test(t)) return new Response('bad token', { status: 400 });
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
  }
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // 잠든 채로 응답(비용 절약)
    this.core = null; this.touched = 0; this.rate = new WeakMap();
    this.ctx.blockConcurrencyWhile(async () => {
      this.core = new RoomCore(await this.ctx.storage.get('tree'), await this.ctx.storage.get('hostKey'));
      this.touched = (await this.ctx.storage.get('touched')) || 0;
    });
  }
  sctx(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  async fetch(req) {
    if (this.ctx.getWebSockets().length >= MAX_SOCKS) return new Response('room full', { status: 503 });
    const token = new URL(req.url).searchParams.get('t') || '';
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const c = { host: false, token }; server.serializeAttachment(c);
    server.send(JSON.stringify({ t: 'hello', now: Date.now() }));
    server.send(JSON.stringify({ t: 'snap', tree: view(this.core.tree, c) }));
    return new Response(null, { status: 101, webSocket: client });
  }
  // 한 연결이 너무 빨리 보내면 막음(교사는 넉넉히). 2초에 학생 20번 / 교사 200번.
  limited(ws, host) {
    const n = Date.now(); let r = this.rate.get(ws);
    if (!r || n - r.t0 > 2000) { r = { t0: n, c: 0 }; this.rate.set(ws, r); }
    return ++r.c > (host ? 200 : 20);
  }
  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > 400000) return;
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const c = this.sctx(ws);
    if (this.limited(ws, c.host)) { try { ws.send(JSON.stringify({ t: 'ack', i: msg.i, ok: false, err: '너무 빨라요', rate: true })); } catch { } return; }
    const r = this.core.handle(msg, c, Date.now());
    if (r.becomeHost) { c.host = true; ws.serializeAttachment(c); }
    if (r.keyChanged || r.changes) {
      if (r.wiped) { await this.ctx.storage.deleteAll(); await this.ctx.storage.deleteAlarm(); this.touched = 0; }
      else {
        await this.ctx.storage.put('tree', this.core.tree);
        if (r.keyChanged) await this.ctx.storage.put('hostKey', this.core.hostKey);
        const n = Date.now();
        if (n - this.touched > 3600000) { this.touched = n; await this.ctx.storage.put('touched', n); await this.ctx.storage.setAlarm(n + KEEP_MS); }
      }
    }
    if (r.snap) { try { ws.send(JSON.stringify({ t: 'snap', tree: view(this.core.tree, c) })); } catch { } }
    if (r.changes && !r.snap) {
      for (const s of this.ctx.getWebSockets()) {
        const sc = this.sctx(s); let ch = r.changes;
        if (!sc.host) ch = viewChanges(this.core.tree, ch, sc);
        if (!ch.length) continue;
        try { s.send(JSON.stringify({ t: 'd', ch })); } catch { }   // 보낸 사람 포함(먼저 변경 → 그다음 확인)
      }
    } else if (r.changes && r.snap) {           // 방 만들기/옛 방 이어받기: 다른 연결에게는 바뀐 부분만
      for (const s of this.ctx.getWebSockets()) {
        if (s === ws) continue; const sc = this.sctx(s);
        const ch = sc.host ? r.changes : viewChanges(this.core.tree, r.changes, sc);
        if (ch.length) { try { s.send(JSON.stringify({ t: 'd', ch })); } catch { } }
      }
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
    this.core = new RoomCore({}, null); this.touched = 0;
  }
}
