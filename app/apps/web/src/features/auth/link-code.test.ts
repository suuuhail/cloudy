import { describe, expect, it } from 'vitest';
import { linkCodeFromHash } from './link-code';

describe('linkCodeFromHash (invite and reset links, ADR 0009)', () => {
  const code = 'A'.repeat(20) + '-_' + 'b9'.repeat(10) + 'z';

  it('reads the 43-character base64url code after #', () => {
    expect(code).toHaveLength(43);
    expect(linkCodeFromHash(`#${code}`)).toBe(code);
    expect(linkCodeFromHash(code)).toBe(code);
  });

  it('refuses anything else', () => {
    for (const hash of ['', '#', `#${code}x`, `#${code.slice(1)}`, `#${code.slice(1)}=`, `#${code.slice(0, 42)}/`, '#<script>']) {
      expect(linkCodeFromHash(hash), hash).toBeNull();
    }
  });
});
