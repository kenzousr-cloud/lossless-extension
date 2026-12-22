import test from 'node:test';
import assert from 'node:assert/strict';
import { RacingProvider } from '../src/providers/racing.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../src/types.js';

function provider(
  tracks: QobuzTrack[],
  getStream: (id: string) => Promise<QobuzStream | null>,
): QobuzProvider {
  return {
    async search(_query: string, _quality: Quality, _atmos: string) { return tracks; },
    async getStream(id: string) { return getStream(id); },
  };
}

const track = (id: string): QobuzTrack => ({
  upstreamId: id,
  title: 'Example Song',
  artist: 'Example Artist',
  album: 'Example Album',
  duration: 210,
});

test('search merges matching tracks from multiple providers into one result', async () => {
  const first = provider([track('one')], async () => null);
  const second = provider([track('two')], async () => null);
  const other = provider([{ ...track('three'), title: 'Different Song' }], async () => null);
  const racing = new RacingProvider([
    { name: 'first', provider: first },
    { name: 'second', provider: second },
    { name: 'other', provider: other },
  ]);

  const results = await racing.search('Example Song', 'LOSSLESS', 'auto');
  assert.equal(results.length, 2);
  assert.equal(results[0].title, 'Example Song');
  assert.ok(results[0].upstreamId.startsWith('racing:v1:'));
});

test('stream lookup falls back to the next provider when the first fails', async () => {
  const first = provider([track('one')], async () => { throw new Error('first source failed'); });
  const second = provider([track('two')], async () => ({
    url: 'https://cdn.example/audio.mp3', format: 'mp3', quality: 'HIGH',
  }));
  const third = provider([track('three')], async () => ({
    url: 'https://cdn.example/audio.flac', format: 'flac', quality: 'LOSSLESS',
    manifest: 'none', encrypted: false,
  }));
  const racing = new RacingProvider([
    { name: 'first', provider: first },
    { name: 'second', provider: second },
    { name: 'third', provider: third },
  ]);

  const [result] = await racing.search('Example Song', 'LOSSLESS', 'auto');
  const stream = await racing.getStream(result.upstreamId, 'LOSSLESS', 'auto');
  assert.equal(stream?.url, 'https://cdn.example/audio.flac');
});

test('search returns no results when providers are reachable but find no tracks', async () => {
  const empty = provider([], async () => null);
  const racing = new RacingProvider([{ name: 'empty', provider: empty }]);
  assert.deepEqual(await racing.search('missing', 'LOSSLESS', 'auto'), []);
});

test('search rejects when every provider fails', async () => {
  const broken: QobuzProvider = {
    async search() { throw new Error('offline'); },
    async getStream() { return null; },
  };
  const racing = new RacingProvider([{ name: 'broken', provider: broken }]);
  await assert.rejects(racing.search('missing', 'LOSSLESS', 'auto'), /offline/);
});
