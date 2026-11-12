/**
 * Native scheduling (engine.md §5), the T-30 min gate (blocked + re-check), and expired prepared
 * refs (engine.md §7), with Sandbox connector variants: one that schedules on the platform, one with
 * a long prepare lead.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxConnector } from '../../src/connectors/sandbox/index';
import type { Connector } from '../../src/connectors/sdk';
import type { ConnectorEngineExtras } from '../../src/engine/connector-extras';
import { useTestDatabase } from '../helpers/db';
import { attemptsOf, createHarness, deliveryRow, newPiece, ownerWorkspace, partKey, partsOf, runFor, sandboxChannel, stateTrail, target, type Harness } from './harness';

const nativeSandbox: Connector & ConnectorEngineExtras = {
  ...sandboxConnector,
  manifest: { ...sandboxConnector.manifest, capabilities: { ...sandboxConnector.manifest.capabilities, nativeSchedule: true }, prepareLeadSeconds: () => 600 },
  nativeScheduleApplies: () => true,
} as Connector & ConnectorEngineExtras;

const longLeadSandbox: Connector = {
  ...sandboxConnector,
  manifest: { ...sandboxConnector.manifest, prepareLeadSeconds: () => 3600 },
} as Connector;

describe('native scheduling', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(tdb(), { connectors: { sandbox: nativeSandbox as Connector } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('commits during prepare with the platform schedule, then verifies at due + 2 min', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const due = new Date(h.clock.t + 30 * 60_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    expect((await deliveryRow(h, id)).prepare_at.getTime()).toBe(due.getTime() - 600_000);

    await runFor(h, 21 * 60_000, 60_000);
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('ready');
    expect(d.platform_scheduled).toBe(true);
    const [part] = await partsOf(h, id);
    const post = h.platform.posts().find((p) => p.partKey === partKey(part?.id as string));
    expect(post?.publishAt).toBe(due.toISOString());

    // Due passes: nothing is committed again; the verify read at due + 2 min confirms it.
    await runFor(h, 12 * 60_000, 60_000);
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect(d.verification).toBe('verified');
    expect((await attemptsOf(h, id)).map((a) => a.outcome)).toEqual(['accepted']);
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)]).toBe(1);
    expect(await stateTrail(h, id)).toEqual(expect.arrayContaining(['preparing>ready', 'ready>publishing', 'publishing>published']));
  });

  it('an unknown native commit is reconciled with the same publish time', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'native_key' });
    const due = new Date(h.clock.t + 20 * 60_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    const [part] = await partsOf(h, id);
    h.platform.injectFault({ partKey: partKey(part?.id as string) }, 'server_error_before_create');
    await runFor(h, 11 * 60_000, 60_000);
    const d = await deliveryRow(h, id);
    expect(d.state).toBe('ready');
    expect(d.platform_scheduled).toBe(true);
    const post = h.platform.posts().find((p) => p.partKey === partKey(part?.id as string));
    expect(post?.publishAt).toBe(due.toISOString());
    await runFor(h, 12 * 60_000, 60_000);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)]).toBe(1);
  });
});

describe('long prepare lead', () => {
  const tdb = useTestDatabase({ queues: true, workerMax: 8, appMax: 4 });
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness(tdb(), { connectors: { sandbox: longLeadSandbox } });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('the T-30 min gate blocks a ready delivery; a re-check after the fix schedules it again', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'container' });
    const due = new Date(h.clock.t + 2 * 3600_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    await runFor(h, 61 * 60_000, 60_000); // T-59 min: prepared
    expect((await deliveryRow(h, id)).state).toBe('ready');
    await h.t.dbs.owner.updateTable('channel').set({ health: 'needs_reconnect', health_reason: 'token revoked' }).where('id', '=', ch).execute();
    await runFor(h, 30 * 60_000, 60_000); // past T-30
    let d = await deliveryRow(h, id);
    expect(d.state).toBe('blocked');
    expect(d.state_reason).toMatch(/Reconnect/);
    await h.t.dbs.owner.updateTable('channel').set({ health: 'healthy', health_reason: null }).where('id', '=', ch).execute();
    await runFor(h, 31 * 60_000, 60_000); // past due
    d = await deliveryRow(h, id);
    expect(d.state).toBe('published');
    expect(await stateTrail(h, id)).toEqual(expect.arrayContaining(['ready>blocked', 'blocked>scheduled', 'scheduled>preparing']));
  });

  it('expired prepared refs are prepared again before commit', async () => {
    const owner = await ownerWorkspace(h.t);
    const ch = await sandboxChannel(h, owner.workspaceId, { idempotency: 'container' });
    const due = new Date(h.clock.t + 2 * 3600_000);
    const { deliveryIds } = await newPiece(h, owner, { targets: [target(ch)], schedule: { mode: 'at', at: due.toISOString() } });
    const id = deliveryIds[0] as string;
    await runFor(h, 61 * 60_000, 60_000);
    expect((await deliveryRow(h, id)).state).toBe('ready');
    await runFor(h, 31 * 60_000, 60_000); // past the T-30 gate (which checks expiry against due)
    expect((await deliveryRow(h, id)).state).toBe('ready');
    const [part] = await partsOf(h, id);
    const firstContainer = (part?.prepared_ref as { containerId?: string } | null)?.containerId;
    expect(firstContainer).toBeTruthy();
    // The container "expires" before due, after the gate: commit must prepare again first.
    await h.t.dbs.owner.updateTable('part').set({ prepared_expires_at: new Date(h.clock.t + 60_000) }).where('id', '=', part?.id as string).execute();
    await runFor(h, 30 * 60_000, 60_000);
    expect((await deliveryRow(h, id)).state).toBe('published');
    expect(await stateTrail(h, id)).not.toContain('ready>blocked');
    const [after] = await partsOf(h, id);
    const secondContainer = (after?.prepared_ref as { containerId?: string } | null)?.containerId;
    expect(secondContainer).toBeTruthy();
    expect(secondContainer).not.toBe(firstContainer);
    expect(h.platform.counters().postsByPartKey[partKey(part?.id as string)]).toBe(1);
  });
});
