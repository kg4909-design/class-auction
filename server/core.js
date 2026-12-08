// 방 하나의 데이터(JSON 나무)와 "누가 무엇을 할 수 있는가"를 정하는 순수 로직.
// Cloudflare 서버에도, 시험용 가짜 서버에도 똑같이 쓰입니다.
// 규칙은 Firebase 와 같아요: null = 없음, 빈 객체 = 없음(부모까지 정리됨).
//
// 역할
//  · 교사(host): 방을 만들 때 정한 PIN 열쇠(key)로 인증한 연결. 모든 것을 쓸 수 있음.
//  · 학생: 그 밖의 모든 연결. 읽기는 "가려진 화면"만, 쓰기는 입찰(bid)·자리(claim)·마감(finalize)뿐.
//    - 입찰은 서버가 직접 검사(코인 초과·본인 아님·시간 지남·낙찰 한도 등)
//    - 다른 학생의 코인, 아직 공개 안 된 블라인드 물품 이름, 교사 PIN 열쇠는 학생에게 아예 보내지 않음

const BAD = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_BYTES = 1500000;
export const AUTH_MAX_FAILS = 5, AUTH_WINDOW_MS = 60000;

export function splitPath(p) {
  const parts = String(p == null ? '' : p).split('/').filter(Boolean);
  if (parts.length > 8) throw new Error('경로가 너무 깊어요');
  for (const k of parts) if (BAD.has(k) || k.length > 80) throw new Error('허용되지 않는 경로');
  return parts;
}
export function norm(v, depth = 0) {
  if (v === undefined) throw new Error('undefined');
  if (v === null) return null;
  if (depth > 10) throw new Error('너무 깊은 값');
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('숫자 아님'); return v; }
  if (typeof v === 'string') { if (v.length > 20000) throw new Error('글이 너무 길어요'); return v; }
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) { const o = {}; v.forEach((x, i) => { const n = norm(x, depth + 1); if (n !== null) o[i] = n; }); return Object.keys(o).length ? o : null; }
  if (typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) { if (BAD.has(k)) throw new Error('허용되지 않는 키'); const n = norm(v[k], depth + 1); if (n !== null) o[k] = n; }
    return Object.keys(o).length ? o : null;
  }
  throw new Error('저장할 수 없는 값');
}
export function getAt(tree, parts) {
  let n = tree;
  for (const k of parts) { if (n == null || typeof n !== 'object') return null; n = n[k]; }
  return n === undefined ? null : n;
}
export function setAt(tree, parts, v) {
  if (!parts.length) return v && typeof v === 'object' ? v : {};
  const chain = [tree]; let n = tree;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (n[k] == null || typeof n[k] !== 'object') { if (v === null) return tree; n[k] = {}; }
    n = n[k]; chain.push(n);
  }
  const last = parts[parts.length - 1];
  if (v === null) delete n[last]; else n[last] = v;
  for (let i = parts.length - 1; i > 0; i--) { const parent = chain[i - 1], key = parts[i - 1]; if (Object.keys(parent[key]).length === 0) delete parent[key]; else break; }
  return tree;
}
export function deepEq(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a), kb = Object.keys(b); if (ka.length !== kb.length) return false;
  for (const k of ka) if (!deepEq(a[k], b[k])) return false;
  return true;
}
const clone = v => v == null ? null : JSON.parse(JSON.stringify(v));

/* ---------------- 경매 규칙 (화면의 30_core.js 와 같은 규칙) ---------------- */
const int = (v, d = 0) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const clampN = (n, a, b) => Math.min(b, Math.max(a, n));
const DEFAULTS = { currency: '코인', startCoins: 100, maxWins: 1, countdownSec: 15, extendSec: 3, increments: '1,5,10', bidMode: 'three', bonusCap: 50, round: 1, autoReveal: false, studentSound: false };
export function settingsOf(T) {
  const s = { ...DEFAULTS, ...((T && T.settings) || {}) };
  s.maxWins = Math.max(0, int(s.maxWins, 1)); s.extendSec = clampN(int(s.extendSec, 3), 1, 15);
  s.round = Math.max(1, int(s.round, 1)); s.bidMode = s.bidMode === 'step' ? 'step' : 'three';
  return s;
}
export function incsOf(set) {
  const l = String(set.increments).split(/[,\s]+/).map(x => int(x, 0)).filter(x => x > 0);
  return l.length ? [...new Set(l)].slice(0, 4) : [1, 5, 10];
}
const stepInc = (set, a) => { const l = incsOf(set); return l[Math.min(Math.max(0, int(a && a.step, 0)), l.length - 1)]; };
const labelOf = (T, st) => { if (!st) return '?'; const anon = !!(T && T.meta && T.meta.anon); return (anon || !st.name) ? `${st.num}번` : `${st.num}번 ${st.name}`; };
const sidByToken = (T, token) => { if (!token) return null; const sts = (T && T.students) || {}; for (const id of Object.keys(sts)) if (sts[id] && sts[id].claim === token) return id; return null; };

/* ---------------- 학생에게 보여 줄 "가려진 화면" ---------------- */
export function view(T, ctx) {
  if (ctx && ctx.host) return T;
  const out = {}, own = sidByToken(T, ctx && ctx.token), anon = !!(T.meta && T.meta.anon);
  for (const k of Object.keys(T)) {
    const v = T[k];
    if (k === 'meta') { const m = { ...v }; delete m.pin; delete m.bookName; out.meta = m; }
    else if (k === 'students') {
      out.students = {};
      for (const id of Object.keys(v)) {
        const s = v[id], me = id === own, o = { num: s.num, wins: s.wins || 0 };
        if (s.name && (!anon || me)) o.name = s.name;
        if (me) { o.coins = s.coins || 0; o.bonus = s.bonus || 0; }
        if (s.claim) o.claim = me ? s.claim : 'x';
        out.students[id] = o;
      }
    } else if (k === 'items') {
      out.items = {};
      for (const id of Object.keys(v)) { const it = { ...v[id] }; if (it.blind && !it.revealed) delete it.name; out.items[id] = it; }
    } else if (k === 'auction') {
      const a = clone(v), r = a.result, it = (T.items || {})[a.itemId];
      if (r && it && it.blind && !it.revealed && !a.revealed) delete r.itemName;
      out.auction = a;
    } else out[k] = v;
  }
  return out;
}
// 바뀐 경로 → 학생 연결에 알려 줄 (경로, 값) 목록. 학생/물품은 한 명·한 개 단위로 다시 보냄.
export function viewChanges(T, changes, ctx) {
  if (ctx && ctx.host) return changes;
  const vt = view(T, ctx), seen = new Set(), out = [];
  for (const [p] of changes) {
    let parts = p ? p.split('/') : [];
    if ((parts[0] === 'students' || parts[0] === 'items') && parts.length > 2) parts = parts.slice(0, 2);
    if (parts[0] === 'meta' && parts.length > 1 && (parts[1] === 'pin' || parts[1] === 'bookName')) continue;
    if (parts[0] === 'auction' && parts.length > 1) parts = ['auction'];
    const key = parts.join('/'); if (seen.has(key)) continue; seen.add(key);
    out.push([key, clone(getAt(vt, parts))]);
  }
  return out;
}

export class RoomCore {
  constructor(tree, hostKey) { this.tree = tree && typeof tree === 'object' ? tree : {}; this.hostKey = hostKey || null; this.fails = []; }
  empty() { return !Object.keys(this.tree).length && !this.hostKey; }

  // 메시지 하나 처리 → { ack, changes?, wiped?, becomeHost?, keyChanged?, snap? }
  handle(msg, ctx = {}, now = Date.now()) {
    const i = msg && msg.i, no = err => ({ ack: { t: 'ack', i, ok: false, err, bad: true } });
    try {
      switch (msg.op) {
        case 'time': return { ack: { t: 'ack', i, ok: true, now } };
        case 'get': return { ack: { t: 'ack', i, ok: true, val: clone(getAt(view(this.tree, ctx), splitPath(msg.path))) } };
        case 'create': {
          if (!this.empty()) return { ack: { t: 'ack', i, ok: false, err: 'exists' } };
          if (typeof msg.key !== 'string' || msg.key.length < 8 || msg.key.length > 200) return no('열쇠가 올바르지 않아요');
          const t = norm(msg.tree); if (!t || !t.meta) return no('방 정보가 올바르지 않아요'); delete t.meta.pin;
          this.tree = t; this.hostKey = msg.key;
          return { ack: { t: 'ack', i, ok: true }, becomeHost: true, keyChanged: true, changes: [['', t]], snap: true };
        }
        case 'auth': {
          this.fails = this.fails.filter(t => now - t < AUTH_WINDOW_MS);
          if (this.fails.length >= AUTH_MAX_FAILS) return { ack: { t: 'ack', i, ok: false, err: 'locked' } };
          if (typeof msg.key !== 'string') return { ack: { t: 'ack', i, ok: false, err: 'bad_key' } };
          let moved = false;
          if (!this.hostKey && this.tree.meta && typeof this.tree.meta.pin === 'string') {   // 옛 방(PIN 해시가 데이터 안에 있던 때) 이어받기
            if (this.tree.meta.pin === msg.key) { this.hostKey = msg.key; delete this.tree.meta.pin; moved = true; }
          }
          if (!this.hostKey) return { ack: { t: 'ack', i, ok: false, err: this.empty() ? 'no_room' : 'bad_key' } };
          if (this.hostKey !== msg.key) { this.fails.push(now); return { ack: { t: 'ack', i, ok: false, err: 'bad_key' } }; }
          return { ack: { t: 'ack', i, ok: true }, becomeHost: true, keyChanged: moved, snap: true, changes: moved ? [['meta/pin', null]] : undefined };
        }
        case 'upd': {
          if (!ctx.host) return no('권한이 없어요');
          const list = Object.entries(msg.map || {}); if (!list.length) return { ack: { t: 'ack', i, ok: true } };
          const next = []; for (const [p, v] of list) next.push([splitPath(p).join('/'), norm(v)]);
          return this._commit(i, next, false);
        }
        case 'cas': {
          const parts = splitPath(msg.path), key = parts.join('/'), cur = getAt(this.tree, parts);
          const claimPath = parts.length === 3 && parts[0] === 'students' && parts[2] === 'claim';
          if (!ctx.host) {
            if (!claimPath || !ctx.token) return no('권한이 없어요');
            const nv = msg.val === undefined ? null : msg.val; if (!(nv === null || nv === ctx.token)) return no('권한이 없어요');
            if (!this.tree.students || !this.tree.students[parts[1]]) return no('없는 번호예요');
          }
          const exp = msg.expect === undefined ? null : msg.expect;
          // 학생에게는 남의 열쇠가 'x' 로만 보이므로, 'x' 를 기대했다면 "누군가 쓰고 있음"으로 취급
          if (!ctx.host && exp === 'x' && cur && cur !== ctx.token) return { ack: { t: 'ack', i, ok: false, val: 'x' } };
          if (!deepEq(cur, exp)) return { ack: { t: 'ack', i, ok: false, val: ctx.host ? cur : (cur && cur !== ctx.token ? 'x' : cur) } };
          const nv = norm(msg.val), changes = [];
          if (!ctx.host && nv === ctx.token) {            // 한 기기는 한 자리만: 이전 자리는 비워 줌
            for (const id of Object.keys(this.tree.students || {})) if (id !== parts[1] && this.tree.students[id].claim === ctx.token) changes.push([`students/${id}/claim`, null]);
          }
          changes.push([key, nv]);
          const r = this._commit(i, changes, true);
          if (r.ack.ok) r.ack.val = clone(getAt(this.tree, parts));
          return r;
        }
        case 'bid': return this._bid(i, msg, ctx, now);
        case 'finalize': return this._finalize(i, now);
        default: return no('unknown op');
      }
    } catch (e) { return no(String(e.message || e)); }
  }

  _commit(i, changes, strict) {
    const backup = JSON.stringify(this.tree);
    for (const [p, v] of changes) this.tree = setAt(this.tree, p ? p.split('/') : [], v);
    if (JSON.stringify(this.tree).length > MAX_BYTES) { this.tree = JSON.parse(backup); return { ack: { t: 'ack', i, ok: false, err: '방 데이터가 너무 커요', bad: true } }; }
    const wiped = changes.some(([p, v]) => p === '' && v === null);
    if (wiped) this.hostKey = null;
    return { ack: { t: 'ack', i, ok: true }, changes, wiped };
  }

  _bid(i, msg, ctx, now) {
    const T = this.tree, fail = reason => ({ ack: { t: 'ack', i, ok: false, late: true, reason } });
    const sid = sidByToken(T, ctx.token), st = sid && T.students[sid], a = T.auction, amt = msg.amt;
    if (!st || !a) return fail('seat');
    if (!Number.isInteger(amt) || amt < 0 || amt > 1e9) return fail('amount');
    const set = settingsOf(T);
    if (!(a.status === 'open' || a.status === 'counting')) return fail('status');
    if (a.status === 'counting' && (a.endsAt || 0) <= now) return fail('time');
    if (a.topId === sid) return fail('top');
    if (set.maxWins > 0 && (st.wins || 0) >= set.maxWins) return fail('wins');
    if (amt > (st.coins || 0)) return fail('coins');
    const first = (a.bids || 0) === 0;
    if (!(amt > (a.cur || 0) || (first && amt === a.cur && a.cur > 0))) return fail('low');
    if (set.bidMode === 'step' && !(first && amt === a.cur) && amt - (a.cur || 0) < stepInc(set, a)) return fail('step');
    const n = { ...a, cur: amt, topId: sid, topLabel: labelOf(T, st), bids: (a.bids || 0) + 1, seq: (a.seq || 0) + 1 };
    const rec = Object.values(a.recent || {}).slice(-4); rec.push({ l: n.topLabel, v: amt, t: now }); n.recent = rec;
    if (a.status === 'counting') n.endsAt = Math.max(a.endsAt, now + set.extendSec * 1000);
    const r = this._commit(i, [['auction', norm(n)]], true); if (r.ack.ok) r.ack.committed = true; return r;
  }

  // 시간이 끝났으면 낙찰/유찰을 정하고, 코인·물품까지 한 번에 처리(여러 화면이 불러도 한 번만 처리됨)
  _finalize(i, now) {
    const T = this.tree, a = T.auction;
    if (!a || a.status !== 'counting' || (a.endsAt || 0) > now) return { ack: { t: 'ack', i, ok: true, noop: true } };
    const it = (T.items || {})[a.itemId] || {}, set = settingsOf(T), seq = (a.seq || 0) + 1;
    const base = { itemId: a.itemId, itemName: it.name || '', seq, ts: now, applied: true };
    const stu = a.topId ? (T.students || {})[a.topId] : null, ch = [];
    if (a.topId && stu && (stu.coins || 0) >= (a.cur || 0)) {
      const price = a.cur || 0;
      ch.push(['auction', norm({ ...a, status: 'sold', endsAt: null, seq, result: { ...base, kind: 'sold', winnerId: a.topId, winnerLabel: a.topLabel || labelOf(T, stu), price } })]);
      ch.push([`students/${a.topId}/coins`, Math.max(0, (stu.coins || 0) - price)], [`students/${a.topId}/wins`, (stu.wins || 0) + 1], [`students/${a.topId}/applySeq`, seq]);
      if (it.name !== undefined || T.items && T.items[a.itemId]) {
        ch.push([`items/${a.itemId}/status`, 'sold'], [`items/${a.itemId}/winner`, a.topId], [`items/${a.itemId}/price`, price], [`items/${a.itemId}/round`, set.round]);
        if (set.autoReveal && it.blind) { ch.push([`items/${a.itemId}/revealed`, true]); ch[0][1].revealed = true; }
      }
    } else {
      ch.push(['auction', norm({ ...a, status: 'unsold', endsAt: null, seq, result: { ...base, kind: 'unsold', reason: a.topId ? 'coin' : 'nobid', price: 0 } })]);
      if (T.items && T.items[a.itemId]) ch.push([`items/${a.itemId}/status`, 'unsold']);
    }
    return this._commit(i, ch, true);
  }
}
