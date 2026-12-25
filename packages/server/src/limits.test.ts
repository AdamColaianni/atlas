import { describe, expect, test } from 'vitest';
import { AuthFailures, DeviceRate, TokenMemory, clientAddress, type AuthFailureSummary } from './limits.js';

const ID_A = '01MAGQ0WB7AQFZ5KBRPH75F3EX';
const ID_B = '01MAGQ0WNW37QAT3FRF1JPFXEF';
const token = (id: string, secret = 'a'.repeat(43)): string => `atlas_${id}_${secret}`;

describe('AuthFailures', () => {
  function make(options: { globalPerMinute?: number; clientPerMinute?: number; maxClients?: number } = {}) {
    const clock = { now: 1_000_000 };
    const reports: AuthFailureSummary[] = [];
    const failures = new AuthFailures({
      globalPerMinute: options.globalPerMinute ?? 10,
      clientPerMinute: options.clientPerMinute ?? 3,
      maxClients: options.maxClients ?? 100,
      report: (summary) => reports.push(summary),
      now: () => clock.now,
    });
    return { clock, reports, failures };
  }

  test('a client is over budget after its own failures, and everyone is after the global count', () => {
    const { failures } = make();
    for (let i = 0; i < 3; i++) {
      expect(failures.over('a')).toBe(false);
      failures.failed('a');
    }
    expect(failures.over('a')).toBe(true);
    expect(failures.over('b')).toBe(false);
    for (const client of ['b', 'c', 'd', 'e', 'f', 'g', 'h']) failures.failed(client);
    // Ten failures in all: now every client is over, one that never failed included.
    expect(failures.over('z')).toBe(true);
    failures.close();
  });

  test('a new minute starts the counts again and reports the last one, in numbers only', () => {
    const { failures, clock, reports } = make();
    for (let i = 0; i < 4; i++) failures.failed('a');
    failures.failed('b');
    failures.refused();
    failures.refused();
    expect(failures.over('a')).toBe(true);
    clock.now += 60_000;
    expect(failures.over('a')).toBe(false);
    expect(reports).toEqual([{ failed: 5, refused: 2, clients: 2 }]);
    // A minute in which nothing failed says nothing.
    clock.now += 60_000;
    expect(failures.over('a')).toBe(false);
    failures.close();
    expect(reports).toHaveLength(1);
  });

  test('the table of clients is bounded: clients beyond it share one count', () => {
    const { failures } = make({ globalPerMinute: 1_000_000, clientPerMinute: 3, maxClients: 50 });
    for (let i = 0; i < 50; i++) failures.failed(`client-${i}`);
    // 10,000 more addresses, one failure each: they share the one count left, and are over it after three.
    for (let i = 0; i < 10_000; i++) failures.failed(`late-${i}`);
    expect(failures.over('late-new')).toBe(true);
    expect(failures.over('client-7')).toBe(false);
    const reports: AuthFailureSummary[] = [];
    const again = new AuthFailures({ globalPerMinute: 1e6, clientPerMinute: 3, maxClients: 50, report: (summary) => reports.push(summary) });
    for (let i = 0; i < 10_000; i++) again.failed(`client-${i}`);
    again.close();
    expect(reports).toEqual([{ failed: 10_000, refused: 0, clients: 51 }]);
  });
});

describe('TokenMemory', () => {
  test('a remembered device passes with its own token only, with no read of the devices', () => {
    let reads = 0;
    const memory = new TokenMemory(() => (reads++, [ID_A, ID_B]));
    memory.remember(ID_A, token(ID_A));
    expect(memory.mayBeValid(token(ID_A))).toBe(true);
    expect(memory.mayBeValid(token(ID_A, 'b'.repeat(43)))).toBe(false);
    expect(reads).toBe(0);
  });

  test('anything that names no live device cannot be valid; a live device not seen yet may be', () => {
    const clock = { now: 0 };
    let reads = 0;
    let live = [ID_A];
    const memory = new TokenMemory(() => (reads++, live), () => clock.now);
    for (const made of [null, '', 'nope', `atlas_${'x'.repeat(26)}_secret`, token(ID_B), `prefix${token(ID_A)}`]) expect([made, memory.mayBeValid(made)]).toEqual([made, false]);
    expect(memory.mayBeValid(token(ID_A))).toBe(true);
    // However many tokens are tried, the list of devices is read once a second at most.
    for (let i = 0; i < 1000; i++) memory.mayBeValid(token(ID_B, String(i)));
    expect(reads).toBe(1);
    // A device added during the flood is found within a second: a miss has the list read again by then.
    live = [ID_A, ID_B];
    clock.now += 999;
    expect(memory.mayBeValid(token(ID_B))).toBe(false);
    clock.now += 1;
    expect(memory.mayBeValid(token(ID_B))).toBe(true);
    expect(reads).toBe(2);
    // A token that names a device in the list does not have it read again before five seconds are up.
    for (let i = 0; i < 4; i++) {
      clock.now += 1200;
      expect(memory.mayBeValid(token(ID_A))).toBe(true);
    }
    expect(reads).toBe(2);
    clock.now += 1000;
    expect(memory.mayBeValid(token(ID_A))).toBe(true);
    expect(reads).toBe(3);
  });

  test('a device whose token the database refused is forgotten, so a revoked token stops passing', () => {
    const clock = { now: 0 };
    let live = [ID_A];
    const memory = new TokenMemory(() => live, () => clock.now);
    memory.remember(ID_A, token(ID_A));
    // A refused token that only names the device does not wipe what is remembered: wrong secrets still cost no lookup.
    memory.forget(token(ID_A, 'b'.repeat(43)));
    live = [];
    expect(memory.mayBeValid(token(ID_A))).toBe(true);
    expect(memory.mayBeValid(token(ID_A, 'b'.repeat(43)))).toBe(false);
    memory.forget(token(ID_A));
    expect(memory.mayBeValid(token(ID_A))).toBe(false);
  });
});

describe('DeviceRate', () => {
  test('a burst, then the steady rate, for each device by itself', () => {
    const clock = { now: 0 };
    const rate = new DeviceRate(2, 3, () => clock.now);
    expect([rate.take('a'), rate.take('a'), rate.take('a'), rate.take('a')]).toEqual([true, true, true, false]);
    expect(rate.take('b')).toBe(true);
    clock.now += 500;
    expect([rate.take('a'), rate.take('a')]).toEqual([true, false]);
    clock.now += 60_000;
    expect([rate.take('a'), rate.take('a'), rate.take('a'), rate.take('a')]).toEqual([true, true, true, false]);
    expect(rate.retryAfterSeconds()).toBe(1);
  });
});

describe('clientAddress', () => {
  test('the socket address, unless the server is behind a proxy that sets CF-Connecting-IP; then that header and nothing else', () => {
    expect(clientAddress(false, '203.0.113.7', '127.0.0.1')).toBe('127.0.0.1');
    expect(clientAddress(false, undefined, undefined)).toBe('(unknown)');
    expect(clientAddress(true, '203.0.113.7', '172.18.0.3')).toBe('203.0.113.7');
    expect(clientAddress(true, ' 203.0.113.7 ', '172.18.0.3')).toBe('203.0.113.7');
    // Missing, repeated, or not an address: one shared count, never the proxy's own address, which every client has.
    for (const header of [undefined, ['203.0.113.7', '203.0.113.8'], 'made-up', '203.0.113.7, 198.51.100.1', '']) {
      expect(clientAddress(true, header, '172.18.0.3')).toBe('(unknown)');
    }
  });

  test('an IPv6 address counts by its /64', () => {
    expect(clientAddress(true, '2001:db8:1:2::1', undefined)).toBe('2001:db8:1:2::/64');
    expect(clientAddress(true, '2001:0DB8:0001:0002:ffff:ffff:ffff:ffff', undefined)).toBe('2001:db8:1:2::/64');
    expect(clientAddress(true, '2001:db8::1', undefined)).toBe('2001:db8:0:0::/64');
    expect(clientAddress(true, '::1', undefined)).toBe('0:0:0:0::/64');
    expect(clientAddress(false, undefined, '::ffff:127.0.0.1')).toBe('::ffff:127.0.0.1');
    expect(clientAddress(false, undefined, 'fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });
});
