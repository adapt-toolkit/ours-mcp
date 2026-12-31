import { randomUUID } from 'node:crypto';
import { attachOursClient } from '@ours.network/sdk';

export const WAKE_PROMPT = 'New ours mail is available for the identity already bound to this session. Use the ours skill and get_messages now, then handle the unread mail. Do not change identities or reveal message bodies outside the normal get_messages result.';

export class MonitorWatcher {
  constructor({ baseUrl, token = null, profile = null, clientFactory = attachOursClient, fetch: fetchImpl = globalThis.fetch, appServer, stateStore = { save: async () => {} }, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.baseUrl = baseUrl;
    this.headers = token ? { 'x-ours-api-token': token } : {};
    this.fetch = fetchImpl;
    this.profile = profile;
    this.clientFactory = clientFactory;
    this.appServer = appServer;
    this.stateStore = stateStore;
    this.sleep = sleep;
    this.authFailed = false;
    this.running = false;
    this.turnActive = false;
    this.pending = false;
    this.queued = false;
    this.controller = null;
    appServer?.onNotification?.((message) => {
      if (message.method === 'turn/started') { this.turnActive = true; this.pending = false; }
      if (message.method === 'turn/completed') {
        this.turnActive = false;
        if (this.pending && this.current) void this.#wake(this.current.threadId);
      }
    });
  }

  async #client() {
    this.clientPromise ??= this.clientFactory({ ...this.profile, sessionMode: 'external', leaseToken: randomUUID(), env: {} });
    return this.clientPromise;
  }

  async #json(path, signal) {
    const response = await this.fetch(`${this.baseUrl}${path}`, { headers: this.headers, signal });
    if (response.status === 401 || response.status === 403) {
      this.authFailed = true;
      throw new Error('ours daemon authentication failed; monitor disarmed');
    }
    if (!response.ok) throw new Error(`ours daemon returned HTTP ${response.status}`);
    return response.json();
  }

  // The user names an identity; the watch follows its permanent agent ID.
  async #agentId(identity, signal) {
    if (this.resolved?.identity !== identity) {
      const rows = this.profile ? await (await this.#client()).identities() : (await this.#json('/identities', signal)).identities;
      const row = rows?.find((item) => item.name === identity);
      if (!row) throw new Error(`no ours identity named "${identity}"`);
      this.resolved = { identity, id: row.id };
    }
    return this.resolved.id;
  }

  async #wake(threadId) {
    if (this.turnActive || this.pending) { this.queued = true; return; }
    this.pending = true;
    try {
      const result = await this.appServer.startTurn(threadId, WAKE_PROMPT);
      if (this.appServer.readThread && result?.turn?.id) void this.#trackCompletion(threadId, result.turn.id);
      else this.pending = false;
    }
    catch (error) { this.pending = false; throw error; }
  }

  async #trackCompletion(threadId, turnId) {
    try {
      while (this.pending) {
        const result = await this.appServer.readThread(threadId);
        const turn = result?.thread?.turns?.find((item) => item.id === turnId);
        if (turn && turn.status !== 'inProgress') break;
        await this.sleep(250);
      }
    } catch { /* the next notification poll remains recoverable */ }
    this.pending = false;
    if (this.queued && this.current) {
      this.queued = false;
      void this.#wake(this.current.threadId);
    }
  }

  async pollOnce({ identity, threadId, cursor }, signal) {
    const since = cursor == null ? 'tip' : encodeURIComponent(cursor);
    let data;
    let unread;
    let agentId;
    try {
      agentId = await this.#agentId(identity, signal);
      if (this.profile) {
        const client = await this.#client();
        data = await client.readNotificationPage(agentId, { since: cursor == null ? 'tip' : Number(cursor), signal });
        if (cursor == null) unread = await client.unread();
      } else {
        data = await this.#json(`/identities/${agentId}/notifications?since=${since}`, signal);
        if (cursor == null) unread = await this.#json('/unread', signal);
      }
    } catch (error) {
      if (error?.status === 401 || error?.status === 403 || /HTTP (401|403)|authentication/i.test(error?.message || '')) this.authFailed = true;
      throw error;
    }
    const next = { identity, threadId, cursor: String(data.cursor ?? cursor ?? '') };
    await this.stateStore.save(next);
    if (cursor == null) {
      const entry = unread.identities?.find((item) => item.id === agentId);
      if (entry && (Number(entry.count) > 0 || Number(entry.files) > 0)) await this.#wake(threadId);
    } else if (Array.isArray(data.events) && data.events.length > 0) {
      await this.#wake(threadId);
    }
    return next;
  }

  start({ identity, threadId, cursor = null }) {
    this.stop();
    this.resolved = null;
    this.current = { identity, threadId, cursor };
    this.running = true;
    this.authFailed = false;
    this.controller = new AbortController();
    this.loopPromise = this.#loop(this.controller.signal);
    return this.loopPromise;
  }

  async #loop(signal) {
    let delay = 250;
    while (this.running && !signal.aborted) {
      try {
        this.current = await this.pollOnce(this.current, signal);
        delay = 250;
      } catch (error) {
        if (signal.aborted || !this.running) break;
        if (this.authFailed) { this.running = false; throw error; }
        await this.sleep(delay);
        delay = Math.min(delay * 2, 10_000);
      }
    }
  }

  stop() {
    this.running = false;
    this.controller?.abort();
    this.controller = null;
    this.pending = false;
    this.queued = false;
    const clientPromise = this.clientPromise;
    this.clientPromise = null;
    return clientPromise ? clientPromise.then((client) => client.close()).catch(() => {}) : Promise.resolve();
  }
}
