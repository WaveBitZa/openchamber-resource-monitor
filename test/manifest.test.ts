import { describe, expect, test } from 'bun:test';
import { parseManifestJson } from '@openchamber/sdk/schemas';

import manifest from '../package.json';

describe('manifest', () => {
  test('is a section of its own, without a rail icon', async () => {
    const result = parseManifestJson(await Bun.file(new URL('../package.json', import.meta.url)).text());
    expect(result).toMatchObject({ ok: true });
    expect(manifest.openchamber.contributes.panel).not.toHaveProperty('entry');
  });

  test('asks for a height the oldest supported OpenChamber accepts', () => {
    expect(manifest.openchamber.contributes.statusSection.height).toBeLessThanOrEqual(320);
  });
});
