import { describe, expect, it } from 'vitest';
import { networkSettingsSchema } from '../../src/services/settings.js';

describe('publicDomain setting', () => {
  it('accepts host with port and path prefix instead of rejecting/truncating', () => {
    const v = networkSettingsSchema.parse({ publicDomain: 'Panel.Example.com:8443/prefix' });
    expect(v.publicDomain).toBe('panel.example.com:8443/prefix');
  });
  it('still accepts a bare host and empty', () => {
    expect(networkSettingsSchema.parse({ publicDomain: 'panel.example.com' }).publicDomain).toBe('panel.example.com');
    expect(networkSettingsSchema.parse({}).publicDomain).toBe('');
  });
  it('rejects http scheme and credentials', () => {
    expect(() => networkSettingsSchema.parse({ publicDomain: 'http://panel.example.com' })).toThrow();
    expect(() => networkSettingsSchema.parse({ publicDomain: 'user@panel.example.com' })).toThrow();
  });
});
