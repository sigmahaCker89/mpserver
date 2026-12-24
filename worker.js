// Michael's Doom Game - multiplayer server (Cloudflare Worker + Durable Object)
// One global lobby, max 5 players. The first player to join is the host.

const MAX = 5;      // the game lobby
const MALL_MAX = 10; // the store

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' };
const jr = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { 'content-type': 'application/json', ...CORS } });

async function ipHash(request) {
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('x-test-ip') || '';
  if (!ip) return '';
  try {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('mdg1|' + ip));
    return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}

// talk to a Durable Object by name: 'main' (game), 'mall' (store), 'admin' (owner data, bans)
async function call(env, name, op, body) {
  const stub = env.ROOM.get(env.ROOM.idFromName(name));
  const r = await stub.fetch(new Request('https://do/int/' + op, { method: 'POST', body: JSON.stringify(body || {}) }));
  return r.json();
}

export async function api(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const iph = await ipHash(request);
  const op = url.pathname.slice(5);
  let b = {};
  if (request.method === 'POST') { try { b = await request.json(); } catch (e) {} }
  const hasKey = !!(env.OWNER_KEY && String(env.OWNER_KEY).length);
  if (op === 'status') {
    const st = await call(env, 'admin', 'status', { uid: String(url.searchParams.get('uid') || '').slice(0, 40), iph });
    return jr({ claimed: st.claimed, ban: st.ban, shut: st.shut, shutReason: st.shutReason, hasKey });
  }
  if (!hasKey) return jr({ err: 'nokey' });
  if (op === 'claim') return jr(await call(env, 'admin', 'claim', { key: String(b.key || ''), iph, real: String(env.OWNER_KEY) }));
  if (op === 'verify') return jr(await call(env, 'admin', 'verify', { key: String(b.key || ''), iph, real: String(env.OWNER_KEY) }));
  if (op === 'owner') {
    const v = await call(env, 'admin', 'verify', { key: String(b.key || ''), iph, real: String(env.OWNER_KEY) });
    if (!v.ok) return jr({ err: v.slow ? 'slow' : 'bad' }, 403);
    return jr(await ownerCmd(env, b, iph));
  }
  return jr({ err: 'unknown' }, 404);
}

async function ownerCmd(env, b, iph) {
  const rooms = ['main', 'mall'];
  switch (b.cmd) {
    case 'ping': return { ok: 1 };
    case 'who': {
      const out = [];
      for (const r of rooms) { const w = await call(env, r, 'who'); for (const p of w.list || []) out.push({ r, id: p.id, n: p.n, uid: p.uid }); }
      return { ok: 1, list: out };
    }
    case 'kick': {
      if (!rooms.includes(b.r)) return { err: 'room' };
      return call(env, b.r, 'kick', { id: String(b.id) });
    }
    case 'ban': {
      if (!rooms.includes(b.r)) return { err: 'room' };
      const pk = await call(env, b.r, 'peek', { id: String(b.id) });
      if (!pk.ok) return { err: 'gone' };
      const hrs = Math.max(0, Math.min(24 * 3650, +b.hours || 0));
      const until = hrs ? Date.now() + hrs * 3600000 : 0;
      const entry = { id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), uid: pk.uid, iph: pk.iph && pk.iph !== iph ? pk.iph : '', n: pk.n || 'PLAYER', reason: String(b.reason || '').slice(0, 80), until, at: Date.now() };
      await call(env, 'admin', 'ban', { entry });
      await call(env, b.r, 'kick', { id: String(b.id), ban: { reason: entry.reason, until } });
      return { ok: 1 };
    }
    case 'bans': return call(env, 'admin', 'bans');
    case 'unban': return call(env, 'admin', 'unban', { id: String(b.id) });
    case 'reopen': return call(env, 'admin', 'reopen');
    case 'shutdown': {
      const reason = String(b.reason || '').slice(0, 120);
      await call(env, 'admin', 'shut', { on: !!b.on, reason });
      if (b.on) for (const r of rooms) await call(env, r, 'shutall', { reason });
      return { ok: 1 };
    }
    case 'give': {
      const m = b.msg || {};
      if (!['give'].includes(m.t)) return { err: 'msg' };
      if (b.all) { for (const r of rooms) await call(env, r, 'send', { id: '*', msg: m }); return { ok: 1 }; }
      if (!rooms.includes(b.r)) return { err: 'room' };
      return call(env, b.r, 'send', { id: String(b.id), msg: m });
    }
    case 'phase': return call(env, 'main', 'send', { id: 'host', msg: { t: 'setphase', n: Math.max(1, Math.min(10, +b.n || 1)) } });
  }
  return { err: 'cmd' };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return api(request, env, url);
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response("Michael's Doom Game server is running.", {
        headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' },
      });
    }
    const mall = url.pathname.startsWith('/mall');
    const uid = String(url.searchParams.get('uid') || '').slice(0, 40);
    const iph = await ipHash(request);
    const st = await call(env, 'admin', 'status', { uid, iph });
    if (st.ban || st.shut) {
      const pair = new WebSocketPair();
      pair[1].accept();
      try { pair[1].send(JSON.stringify(st.shut && !st.ban ? { t: 'shut', reason: st.shutReason } : { t: 'banned', ban: st.ban })); pair[1].close(); } catch (e) {}
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const h = new Headers(request.headers); h.set('x-iph', iph);
    const id = env.ROOM.idFromName(mall ? 'mall' : 'main');
    return env.ROOM.get(id).fetch(new Request(request, { headers: h }));
  },
};

export class Room {
  constructor(state, env) {
    this.state = state;
    this.lb = {};      // uid -> { n: name, k: kills, s: seconds }  (game room only)
    this.lbSave = 0;
    this.env = env || {};
    this.reset();
    this.ow = { claimed: false, bans: [] };
    this.tries = new Map();
    try { if (state && state.blockConcurrencyWhile) state.blockConcurrencyWhile(async () => { this.lb = (await state.storage.get('lb')) || {}; this.ow = (await state.storage.get('ow')) || this.ow; }); } catch (e) {}
  }

  top() {
    const v = Object.values(this.lb);
    const k = v.filter(x => x.k > 0).sort((a, b) => b.k - a.k).slice(0, 10).map(x => [x.n, x.k]);
    const t = v.filter(x => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 10).map(x => [x.n, x.s]);
    return { k, t };
  }

  stat(m) {
    const uid = String(m.uid || '').slice(0, 32); if (!uid) return;
    const n = String(m.n || 'PLAYER').toUpperCase().replace(/[^A-Z0-9 _-]/g, '').slice(0, 12) || 'PLAYER';
    const k = Math.max(0, Math.min(1e7, Math.floor(+m.k || 0))), s = Math.max(0, Math.min(1e8, Math.floor(+m.s || 0)));
    const o = this.lb[uid] || { n, k: 0, s: 0 };
    o.n = n; o.k = Math.max(o.k, k); o.s = Math.max(o.s, s); this.lb[uid] = o;
    const now = Date.now();
    if (now - this.lbSave > 5000) { this.lbSave = now; try { this.state.storage.put('lb', this.lb); } catch (e) {} }
    this.all({ t: 'lb', lb: this.top() });
    if (this.lbPending !== true) { this.lbPending = true; setTimeout(() => { this.lbPending = false; try { this.state.storage.put('lb', this.lb); } catch (e) {} }, 6000); }
  }

  reset() {
    this.players = new Map(); // id -> { ws, col }
    this.host = null;
    this.st = 'lobby'; // lobby | countdown | playing
    this.alive = new Set();
    this.n = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  saveOw() { try { this.state.storage.put('ow', this.ow); } catch (e) {} }
  activeBan(uid, iph) {
    const now = Date.now();
    this.ow.bans = this.ow.bans.filter(e => !e.until || e.until > now);
    return this.ow.bans.find(e => (uid && e.uid === uid) || (iph && e.iph && e.iph === iph)) || null;
  }
  keyCheck(key, iph, real) {
    const now = Date.now(), k = iph || 'x';
    let t = this.tries.get(k);
    if (t && t.block > now) return { ok: false, slow: true };
    let same = key.length === real.length, d = 0;
    for (let i = 0; i < Math.max(key.length, real.length); i++) d |= (key.charCodeAt(i) || 0) ^ (real.charCodeAt(i) || 0);
    same = same && d === 0;
    if (same) { this.tries.delete(k); return { ok: true }; }
    if (!t || now - t.t0 > 600000) t = { n: 0, t0: now, block: 0 };
    t.n++; if (t.n >= 6) { t.block = now + 600000; t.n = 0; t.t0 = now; }
    this.tries.set(k, t);
    return { ok: false, slow: t.block > now };
  }
  async internal(op, b) {
    switch (op) {
      case 'status': { const e = this.activeBan(b.uid, b.iph); return { claimed: !!this.ow.claimed, shut: !!this.ow.shut, shutReason: this.ow.shutReason || '', ban: e ? { reason: e.reason, until: e.until } : null }; }
      case 'verify': return this.keyCheck(b.key, b.iph, b.real);
      case 'claim': {
        if (this.ow.claimed) return { err: 'claimed' };
        const r = this.keyCheck(b.key, b.iph, b.real);
        if (!r.ok) return { err: r.slow ? 'slow' : 'bad' };
        this.ow.claimed = true; this.saveOw(); return { ok: true };
      }
      case 'shut': this.ow.shut = !!b.on; this.ow.shutReason = b.on ? (b.reason || '') : ''; this.saveOw(); return { ok: 1 };
      case 'shutall': { for (const [, p] of this.players) { this.send(p.ws, { t: 'shut', reason: b.reason || '' }); setTimeout(() => { try { p.ws.close(); } catch (e) {} }, 300); } return { ok: 1 }; }
      case 'reopen': this.ow.claimed = false; this.saveOw(); return { ok: 1 };
      case 'ban': this.ow.bans = this.ow.bans.filter(e => e.uid !== b.entry.uid); this.ow.bans.push(b.entry); this.saveOw(); return { ok: 1 };
      case 'unban': this.ow.bans = this.ow.bans.filter(e => e.id !== b.id); this.saveOw(); return { ok: 1 };
      case 'bans': { this.activeBan('', ''); return { ok: 1, list: this.ow.bans.map(e => ({ id: e.id, n: e.n, reason: e.reason, until: e.until })) }; }
      case 'who': return { list: [...this.players].map(([id, p]) => ({ id, n: p.n || 'PLAYER', uid: p.uid || '' })) };
      case 'peek': { const p = this.players.get(b.id); return p ? { ok: 1, uid: p.uid || '', iph: p.iph || '', n: p.n || 'PLAYER' } : { ok: 0 }; }
      case 'kick': {
        const p = this.players.get(b.id); if (!p) return { err: 'gone' };
        if (p.uid && this.lb[p.uid]) { delete this.lb[p.uid]; try { this.state.storage.put('lb', this.lb); } catch (e) {} this.all({ t: 'lb', lb: this.top() }); }
        this.send(p.ws, b.ban ? { t: 'banned', ban: b.ban } : { t: 'kick' });
        setTimeout(() => { try { p.ws.close(); } catch (e) {} }, 250);
        return { ok: 1 };
      }
      case 'send': {
        const msg = b.msg; if (!msg || (msg.t !== 'give' && msg.t !== 'setphase')) return { err: 'msg' };
        if (b.id === '*') { this.all(msg); return { ok: 1 }; }
        const id = b.id === 'host' ? this.host : b.id, p = this.players.get(id);
        if (!p) return { err: 'gone' };
        this.send(p.ws, msg); return { ok: 1 };
      }
    }
    return { err: 'op' };
  }

  async tagCheck(id, key) {
    const p = this.players.get(id); if (!p || !this.env.OWNER_KEY || typeof key !== 'string') return;
    try { const v = await call(this.env, 'admin', 'verify', { key, iph: p.iph, real: String(this.env.OWNER_KEY) }); if (v.ok) p.owner = true; } catch (e) {}
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      let b = {}; try { b = await request.json(); } catch (e) {}
      const op = new URL(request.url).pathname.split('/').pop();
      return new Response(JSON.stringify(await this.internal(op, b)), { headers: { 'content-type': 'application/json' } });
    }
    this.mall = new URL(request.url).pathname.startsWith('/mall');
    this.meta = { uid: String(new URL(request.url).searchParams.get('uid') || '').slice(0, 40), n: String(new URL(request.url).searchParams.get('n') || '').toUpperCase().replace(/[^A-Z0-9 _-]/g, '').slice(0, 12), iph: request.headers.get('x-iph') || '' };
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    server.accept();
    this.onSocket(server, this.meta);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  all(o, except) { for (const [id, p] of this.players) if (id !== except) this.send(p.ws, o); }
  list() { return [...this.players].map(([id, p]) => ({ id, col: p.col })); }

  // shared by the Cloudflare runtime and the local test server
  onSocket(ws, meta) {
    meta = meta || {};
    if (this.mall) return this.onMallSocket(ws, meta);
    if (this.st !== 'lobby') { this.send(ws, { t: 'busy' }); try { ws.close(); } catch (e) {} return; }
    if (this.players.size >= MAX) { this.send(ws, { t: 'full' }); try { ws.close(); } catch (e) {} return; }
    let col = 0; const used = new Set([...this.players.values()].map(p => p.col));
    while (used.has(col)) col++;
    const id = 'p' + (++this.n);
    this.players.set(id, { ws, col, uid: meta.uid, n: meta.n, iph: meta.iph });
    if (!this.host) this.host = id;
    this.send(ws, { t: 'hi', id, col, host: this.host, players: this.list(), lb: this.top() });
    this.all({ t: 'join', id, col }, id);

    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
      this.onMsg(id, m);
    });
    const gone = () => this.onLeave(id);
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }

  // ---- the store: one open room, max 10, just poses + relays, no game state
  onMallSocket(ws, meta) {
    meta = meta || {};
    if (this.players.size >= MALL_MAX) { this.send(ws, { t: 'full' }); try { ws.close(); } catch (e) {} return; }
    let col = 0; const used = new Set([...this.players.values()].map(p => p.col));
    while (used.has(col)) col++;
    const id = 'm' + (++this.n);
    this.players.set(id, { ws, col, uid: meta.uid, n: meta.n, iph: meta.iph });
    this.send(ws, { t: 'hi', id, col, mall: true, players: this.list() });
    this.all({ t: 'join', id, col }, id);
    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
      if (m.t === 'p') { m.i = id; const me = this.players.get(id); if (me && me.owner) m.ot = 1; else delete m.ot; this.all(m, id); }
      else if (m.t === 'tag') this.tagCheck(id, m.key);
      else if (m.t === 'r') {
        const out = { t: 'r', f: id, d: m.d };
        if (m.to === '*') this.all(out, id); else { const p = this.players.get(m.to); if (p) this.send(p.ws, out); }
      }
    });
    const gone = () => { if (this.players.delete(id)) this.all({ t: 'left', id }); };
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }

  onMsg(id, m) {
    if (!this.players.has(id)) return;
    switch (m.t) {
      case 'stat': this.stat(m); break;
      case 'p': // pose, relayed to everyone else
        m.i = id; { const me = this.players.get(id); if (me && me.owner) m.ot = 1; else delete m.ot; } this.all(m, id); break;
      case 'tag': this.tagCheck(id, m.key); break;
      case 'r': { // generic relay: to '*' (everyone else), 'host', or a player id
        const out = { t: 'r', f: id, d: m.d };
        if (m.to === '*') this.all(out, id);
        else if (m.to === 'host') { const h = this.players.get(this.host); if (h && this.host !== id) this.send(h.ws, out); }
        else { const p = this.players.get(m.to); if (p) this.send(p.ws, out); }
        break;
      }
      case 'start':
        if (id !== this.host || this.st !== 'lobby' || this.players.size < 2) break;
        this.st = 'countdown';
        this.all({ t: 'cd' });
        this.timer = setTimeout(() => {
          this.timer = null;
          if (this.st !== 'countdown') return;
          if (this.players.size < 2) { this.st = 'lobby'; this.all({ t: 'abort' }); return; }
          this.st = 'playing';
          this.alive = new Set(this.players.keys());
          this.all({ t: 'go', players: this.list(), host: this.host });
        }, 3000);
        break;
      case 'dead':
        if (this.st !== 'playing' || !this.alive.has(id)) break;
        this.alive.delete(id);
        this.all({ t: 'dead', id });
        if (this.alive.size === 0) this.finish('dead');
        break;
      case 'fin': // host says the match is over (won)
        if (id === this.host && this.st === 'playing') this.finish('win');
        break;
    }
  }

  finish(why) {
    this.all({ t: 'back', why });
    const ps = [...this.players.values()];
    this.reset();
    setTimeout(() => ps.forEach(p => { try { p.ws.close(); } catch (e) {} }), 400);
  }

  onLeave(id) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    this.alive.delete(id);
    const wasHost = id === this.host;
    if (this.st === 'lobby') {
      if (wasHost) { this.host = this.players.size ? [...this.players.keys()][0] : null; if (this.host) this.all({ t: 'host', id: this.host }); }
      this.all({ t: 'left', id });
      return;
    }
    if (wasHost) {
      this.all({ t: 'hostleft' });
      const ps = [...this.players.values()];
      this.reset();
      setTimeout(() => ps.forEach(q => { try { q.ws.close(); } catch (e) {} }), 400);
      return;
    }
    this.all({ t: 'left', id });
    if (this.st === 'countdown' && this.players.size < 2) { clearTimeout(this.timer); this.timer = null; this.st = 'lobby'; this.all({ t: 'abort' }); }
    else if (this.st === 'playing' && this.alive.size === 0) this.finish('dead');
  }
}
