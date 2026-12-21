// Michael's Doom Game - multiplayer server (Cloudflare Worker + Durable Object)
// One global lobby, max 5 players. The first player to join is the host.

const MAX = 5;

export default {
  async fetch(request, env) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response("Michael's Doom Game server is running.", {
        headers: { 'content-type': 'text/plain', 'access-control-allow-origin': '*' },
      });
    }
    const id = env.ROOM.idFromName('main');
    return env.ROOM.get(id).fetch(request);
  },
};

export class Room {
  constructor(state, env) {
    this.state = state;
    this.reset();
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

  async fetch(request) {
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    server.accept();
    this.onSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) {} }
  all(o, except) { for (const [id, p] of this.players) if (id !== except) this.send(p.ws, o); }
  list() { return [...this.players].map(([id, p]) => ({ id, col: p.col })); }

  // shared by the Cloudflare runtime and the local test server
  onSocket(ws) {
    if (this.st !== 'lobby') { this.send(ws, { t: 'busy' }); try { ws.close(); } catch (e) {} return; }
    if (this.players.size >= MAX) { this.send(ws, { t: 'full' }); try { ws.close(); } catch (e) {} return; }
    let col = 0; const used = new Set([...this.players.values()].map(p => p.col));
    while (used.has(col)) col++;
    const id = 'p' + (++this.n);
    this.players.set(id, { ws, col });
    if (!this.host) this.host = id;
    this.send(ws, { t: 'hi', id, col, host: this.host, players: this.list() });
    this.all({ t: 'join', id, col }, id);

    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
      this.onMsg(id, m);
    });
    const gone = () => this.onLeave(id);
    ws.addEventListener('close', gone);
    ws.addEventListener('error', gone);
  }

  onMsg(id, m) {
    if (!this.players.has(id)) return;
    switch (m.t) {
      case 'p': // pose, relayed to everyone else
        m.i = id; this.all(m, id); break;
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
