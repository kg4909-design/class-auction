// 방 하나의 데이터(JSON 나무)를 다루는 순수 로직. Cloudflare 에도, 시험용 가짜 서버에도 똑같이 쓰입니다.
// 규칙은 Firebase 와 같아요: null = 없음, 빈 객체 = 없음(부모까지 정리됨).

const BAD = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_BYTES = 1500000;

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
// 나무를 직접 고치고, 바뀐 나무를 돌려줌(전체 삭제면 {}).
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

export class RoomCore {
  constructor(tree) { this.tree = tree && typeof tree === 'object' ? tree : {}; }
  // 메시지 하나를 처리 → { ack, changes }  (changes 가 있으면 모두에게 알려야 함)
  handle(msg) {
    const i = msg && msg.i;
    try {
      switch (msg.op) {
        case 'get': return { ack: { t: 'ack', i, ok: true, val: getAt(this.tree, splitPath(msg.path)) } };
        case 'time': return { ack: { t: 'ack', i, ok: true, now: Date.now() } };
        case 'upd': {
          const list = Object.entries(msg.map || {}); if (!list.length) return { ack: { t: 'ack', i, ok: true } };
          const next = []; for (const [p, v] of list) next.push([splitPath(p).join('/'), norm(v)]);
          return this._commit(i, next, { ok: true });
        }
        case 'cas': {
          const parts = splitPath(msg.path), cur = getAt(this.tree, parts);
          if (!deepEq(cur, msg.expect === undefined ? null : msg.expect)) return { ack: { t: 'ack', i, ok: false, val: cur } };
          return this._commit(i, [[parts.join('/'), norm(msg.val)]], { ok: true, val: undefined }, true);
        }
        default: return { ack: { t: 'ack', i, ok: false, err: 'unknown op' } };
      }
    } catch (e) { return { ack: { t: 'ack', i, ok: false, err: String(e.message || e), bad: true } }; }
  }
  _commit(i, changes, ack, echoVal) {
    const backup = JSON.stringify(this.tree);
    for (const [p, v] of changes) this.tree = setAt(this.tree, p ? p.split('/') : [], v);
    if (JSON.stringify(this.tree).length > MAX_BYTES) { this.tree = JSON.parse(backup); return { ack: { t: 'ack', i, ok: false, err: '방 데이터가 너무 커요', bad: true } }; }
    const wiped = changes.some(([p, v]) => p === '' && v === null);
    const out = { t: 'ack', i, ok: true };
    if (echoVal) out.val = getAt(this.tree, changes[0][0] ? changes[0][0].split('/') : []);
    return { ack: out, changes, wiped };
  }
}
