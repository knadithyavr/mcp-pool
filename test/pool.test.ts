import { afterEach, describe, expect, it } from 'vitest';
import type { ServerPool } from '../src/pool.js';
import { makePool, startCount, tempDir, TestClient, toolText, waitFor } from './helpers.js';

const pools: ServerPool[] = [];
function pool(options: Parameters<typeof makePool>[0]): ServerPool {
  const p = makePool(options);
  pools.push(p);
  return p;
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.shutdown()));
});

describe('ServerPool: caching and lazy start', () => {
  it('starts one process for the first session and answers later sessions from cache', async () => {
    const dir = tempDir();
    const p = pool({ dir });
    const a = new TestClient('a', p);
    const init = await a.initialize();
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('fake-server');
    expect((await a.request('tools/list')).result).toHaveProperty('tools');
    expect(startCount(dir)).toBe(1);

    const b = new TestClient('b', p);
    await b.initialize();
    const list = await b.request('tools/list');
    expect((list.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
    expect(startCount(dir)).toBe(1);
    expect(p.stats.cacheHits).toBeGreaterThanOrEqual(2);
  });

  it('serves initialize and tools/list from the on-disk cache without starting anything', async () => {
    const dir = tempDir();
    const first = pool({ dir });
    const a = new TestClient('a', first);
    await a.initialize();
    await a.request('tools/list');
    await first.shutdown();
    expect(startCount(dir)).toBe(1);

    const second = pool({ dir });
    const b = new TestClient('b', second);
    await b.initialize();
    await b.request('tools/list');
    expect(startCount(dir)).toBe(1);
    expect(second.instances).toHaveLength(0);

    // The first real call starts the process on demand.
    expect(toolText(await b.callTool('echo', { x: 1 }))).toBe('{"x":1}');
    expect(startCount(dir)).toBe(2);
  });

  it('discards the cache when the server definition changes', async () => {
    const dir = tempDir();
    const first = pool({ dir });
    await new TestClient('a', first).initialize();
    await first.shutdown();
    const changed = pool({ dir, env: { SOMETHING: 'different' } });
    expect(changed.cache.hasEntries).toBe(false);
  });
});

describe('ServerPool: routing', () => {
  it('keeps responses apart when sessions reuse the same request id', async () => {
    const p = pool({ dir: tempDir() });
    const a = new TestClient('a', p);
    const b = new TestClient('b', p);
    await a.initialize();
    await b.initialize();
    const [ra, rb] = await Promise.all([
      a.request('tools/call', { name: 'slow', arguments: { tag: 'A', ms: 100 } }, 7),
      b.request('tools/call', { name: 'slow', arguments: { tag: 'B', ms: 10 } }, 7),
    ]);
    expect(JSON.parse(toolText(ra)).done).toBe('A');
    expect(JSON.parse(toolText(rb)).done).toBe('B');
    expect(ra.id).toBe(7);
    expect(rb.id).toBe(7);
  });

  it('routes progress notifications to the requesting session with its original token', async () => {
    const p = pool({ dir: tempDir() });
    const a = new TestClient('a', p);
    const b = new TestClient('b', p);
    await a.initialize();
    await b.initialize();
    await a.callTool('slow', { ms: 50 }, { progressToken: 'tok-a' });
    const progress = a.notifications('notifications/progress');
    expect(progress).toHaveLength(1);
    expect(progress[0]!.params!.progressToken).toBe('tok-a');
    expect(b.notifications('notifications/progress')).toHaveLength(0);
    const related = a.messages.find((m) => m.message.method === 'notifications/progress')!.related;
    expect(related).toBeDefined();
  });

  it('forwards cancellation and frees the in-flight slot', async () => {
    const p = pool({ dir: tempDir() });
    const a = new TestClient('a', p);
    await a.initialize();
    void a.request('tools/call', { name: 'hang' }, 'h1');
    await waitFor(() => p.instances[0]?.inflight === 1, 5000, 'request in flight');
    await a.notify('notifications/cancelled', { requestId: 'h1', reason: 'user' });
    expect(p.instances[0]!.inflight).toBe(0);
    expect(toolText(await a.callTool('cancelled'))).toBe('1');
  });

  it('broadcasts list changes and refreshes the cached list', async () => {
    const p = pool({ dir: tempDir() });
    const a = new TestClient('a', p);
    const b = new TestClient('b', p);
    await a.initialize();
    await b.initialize();
    const before = (await a.request('tools/list')).result as { tools: unknown[] };
    await a.callTool('notify');
    await waitFor(
      () => b.notifications('notifications/tools/list_changed').length === 1,
      2000,
      'list_changed',
    );
    const after = (await b.request('tools/list')).result as { tools: unknown[] };
    expect(after.tools.length).toBe(before.tools.length + 1);
  });

  it('routes a server→client request to the only session with work in flight', async () => {
    const p = pool({ dir: tempDir() });
    const a = new TestClient('a', p);
    const b = new TestClient('b', p);
    a.answers.set('elicitation/create', { action: 'accept', content: { ok: true } });
    await a.initialize();
    await b.initialize();
    const response = await a.callTool('elicit');
    expect(JSON.parse(toolText(response)).answer.action).toBe('accept');
    expect(b.messages.some((m) => m.message.method === 'elicitation/create')).toBe(false);
  });

  it('does not pass roots to a shared process', async () => {
    const p = pool({ dir: tempDir() });
    const a = new TestClient('a', p);
    await a.initialize();
    const caps = JSON.parse(toolText(await a.callTool('caps')));
    expect(caps).not.toHaveProperty('roots');
    expect(caps).toHaveProperty('elicitation');
  });

  it('answers ping locally', async () => {
    const dir = tempDir();
    const p = pool({ dir });
    const a = new TestClient('a', p);
    expect((await a.request('ping')).result).toEqual({});
    expect(startCount(dir)).toBe(0);
  });
});

describe('ServerPool: process lifecycle', () => {
  it('stops an idle process and restarts it on the next call', async () => {
    const dir = tempDir();
    const p = pool({ dir, config: { idleTimeoutSec: 1 } });
    const a = new TestClient('a', p);
    await a.initialize();
    await a.callTool('pid');
    expect(p.instances).toHaveLength(1);
    await waitFor(() => p.instances.length === 0, 4000, 'idle stop');
    await a.callTool('pid');
    expect(startCount(dir)).toBe(2);
  });

  it('keeps minInstances running when idle', async () => {
    const dir = tempDir();
    const p = pool({ dir, config: { minInstances: 1, idleTimeoutSec: 1 } });
    await waitFor(() => p.instances[0]?.state === 'ready', 5000, 'prewarm');
    await new Promise((r) => setTimeout(r, 1300));
    expect(p.instances).toHaveLength(1);
  });

  it('fails in-flight requests when the process crashes, then recovers', async () => {
    const dir = tempDir();
    const p = pool({ dir });
    const a = new TestClient('a', p);
    await a.initialize();
    const crashed = await a.callTool('crash');
    expect((crashed.error as { message: string }).message).toMatch(/exited while handling/);
    expect((crashed.error as { message: string }).message).toMatch(/crashing on request/);
    const echo = await a.callTool('echo', { again: true });
    expect(toolText(echo)).toBe('{"again":true}');
    expect(p.stats.crashes).toBe(1);
  });

  it('reports why a server cannot start', async () => {
    const p = pool({ dir: tempDir(), env: { FAKE_FAIL_INIT: '1' } });
    const a = new TestClient('a', p);
    const init = await a.initialize();
    expect((init.error as { message: string }).message).toMatch(/refusing to start/);
    expect(p.status().lastError).toMatch(/refusing to start/);
  });

  it('reports a missing command clearly', async () => {
    const dir = tempDir();
    const p = pool({ dir, config: { command: '/nonexistent/mcp-binary' } });
    const a = new TestClient('a', p);
    const init = await a.initialize();
    expect((init.error as { message: string }).message).toMatch(/cannot start/);
  });

  it('scales out under load in shared mode', async () => {
    const dir = tempDir();
    const p = pool({ dir, config: { maxInstances: 2, scaleUpAt: 1 } });
    const a = new TestClient('a', p);
    await a.initialize();
    const first = a.callTool('slow', { ms: 600 });
    await waitFor(() => p.instances[0]?.inflight === 1, 5000, 'first call in flight');
    void a.callTool('slow', { ms: 600 }); // triggers the second process
    await waitFor(() => p.instances.filter((i) => i.state === 'ready').length === 2, 5000, 'second process');
    const pids = new Set<string>();
    const results = await Promise.all([first, a.callTool('pid'), a.callTool('pid')]);
    for (const r of results.slice(1)) pids.add(toolText(r));
    pids.add(String(JSON.parse(toolText(results[0])).pid));
    expect(pids.size).toBe(2);
  });
});

describe('ServerPool: per-session mode', () => {
  it('gives each session its own process and stops it when the session ends', async () => {
    const dir = tempDir();
    const p = pool({ dir, config: { mode: 'per-session' } });
    const a = new TestClient('a', p);
    const b = new TestClient('b', p);
    await a.initialize();
    await b.initialize();
    const pa = toolText(await a.callTool('pid'));
    const pb = toolText(await b.callTool('pid'));
    expect(pa).not.toBe(pb);
    expect(toolText(await a.callTool('pid'))).toBe(pa);

    p.detach(a);
    await waitFor(() => p.instances.length === 1, 4000, 'owner process stopped');
    expect(p.instances[0]!.owner).toBe('b');
  });

  it('passes roots through to a per-session process', async () => {
    const p = pool({ dir: tempDir(), config: { mode: 'per-session' } });
    const a = new TestClient('a', p);
    await a.initialize();
    const caps = JSON.parse(toolText(await a.callTool('caps')));
    expect(caps).toHaveProperty('roots');
  });
});
