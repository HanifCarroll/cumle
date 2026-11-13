import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

it('CI pins the same Bun and Node versions as mise.toml', () => {
  const mise = readFileSync('mise.toml', 'utf8'), ci = readFileSync('.github/workflows/ci-deploy.yml', 'utf8');
  const bun = mise.match(/bun = "([^"]+)"/)![1], node = mise.match(/node = "([^"]+)"/)![1];
  expect([...ci.matchAll(/bun-version: (\S+)/g)].map(m => m[1])).toEqual([bun, bun]);
  expect([...ci.matchAll(/node-version: (\S+)/g)].map(m => m[1])).toEqual([node, node]);
});
