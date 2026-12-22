import { describe, expect, it } from 'vitest';

import { callerAddress, plainAddress } from '@/modules/shared/index.js';

const from = (value: unknown) => callerAddress({ headers: { 'cf-connecting-ip': value } });

describe('callerAddress', () => {
  it('is the connecting IPv4 address, also when it is written inside IPv6', () => {
    expect(from('192.0.2.7')).toBe('192.0.2.7');
    expect(from('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(from('::ffff:c000:207')).toBe('192.0.2.7');
  });

  it('is the /64 of an IPv6 address, in one spelling', () => {
    for (const address of [
      '2001:db8:1:2::1',
      '2001:db8:1:2:ffff:ffff:ffff:ffff',
      '2001:0DB8:0001:0002:0000:0000:0000:0009',
    ]) {
      expect(from(address)).toBe('2001:db8:1:2::/64');
    }
    expect(from('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(from('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(from('2001:db8::1:0:0:1')).toBe('2001:db8:0:0::/64');
    expect(from('2001:db8:0:0:1::')).toBe('2001:db8:0:0::/64');
    expect(from('::1')).toBe('0:0:0:0::/64');
  });

  it('is undefined without exactly one readable address', () => {
    for (const value of [
      undefined,
      '',
      'unknown',
      '192.0.2.7, 192.0.2.8',
      ['192.0.2.7', '192.0.2.8'],
      '192.0.2.7:443',
      'fe80::1%eth0',
      '1'.repeat(200),
    ]) {
      expect(from(value)).toBeUndefined();
    }
    expect(callerAddress({})).toBeUndefined();
  });

  it('does not read a forwarded address', () => {
    expect(callerAddress({ headers: { 'x-forwarded-for': '192.0.2.7' } })).toBeUndefined();
    expect(
      callerAddress({
        headers: { 'x-forwarded-for': '198.51.100.1', 'cf-connecting-ip': '192.0.2.7' },
      })
    ).toBe('192.0.2.7');
  });
});

describe('plainAddress', () => {
  it('keeps a whole IPv6 address, compressed', () => {
    expect(plainAddress('2001:0db8:0:0:0:0:0:1')).toBe('2001:db8::1');
  });
});
