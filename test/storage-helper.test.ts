import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageHelper } from '../src/storage-helper';
import { FeedEntry } from '../src/types';

const NEWS = 'sensor.news';
const PODCAST = 'sensor.podcast';
const BOTH = `${NEWS},${PODCAST}`;
const AUDIO = 'https://example.com/ep-1.mp3';

const entry = (id: string, source?: string): FeedEntry => ({
  title: `Title ${id}`,
  id,
  link: `https://example.com/${id}`,
  published: '2026-01-02T10:00:00Z',
  ...(source ? { source_entity_id: source } : {}),
});

const dump = (): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) as string)
      .sort()
      .map((key) => [key, localStorage.getItem(key) as string]),
  );

const saveOld = (owner: string, item: FeedEntry, key = item.id as string): void =>
  localStorage.setItem(`rss-accordion-bookmark-${owner}-${key}`, JSON.stringify(item));
const saveOldProgress = (owner: string, currentTime: number, completed = false): void =>
  localStorage.setItem(`rss-accordion-progress-${owner}-${AUDIO}`, JSON.stringify({ currentTime, completed }));

const titles = (helper: StorageHelper): string[] =>
  helper
    .getBookmarkedItems()
    .map((item) => item.title)
    .sort();

describe('StorageHelper', () => {
  beforeEach(() => localStorage.clear());

  it('keeps bookmarks and progress when a feed is added to or removed from the card', () => {
    const before = new StorageHelper([PODCAST]);
    before.setBookmark(entry('p1', PODCAST), true);
    before.setAudioProgress(AUDIO, { currentTime: 90, completed: false }, PODCAST);

    const added = new StorageHelper([NEWS, PODCAST]);
    expect(added.isBookmarked(entry('p1', PODCAST))).toBe(true);
    expect(titles(added)).toEqual(['Title p1']);
    expect(added.getAudioProgress(AUDIO, PODCAST)?.currentTime).toBe(90);

    added.setBookmark(entry('n1', NEWS), true);
    expect(titles(new StorageHelper([PODCAST]))).toEqual(['Title p1']);
    expect(titles(new StorageHelper([NEWS]))).toEqual(['Title n1']);
  });

  it('finds and removes the bookmark of an entry that two of its feeds carry', () => {
    const helper = new StorageHelper([NEWS, PODCAST]);
    helper.setBookmark(entry('shared', PODCAST), true);

    expect(helper.isBookmarked(entry('shared', NEWS))).toBe(true);
    helper.setBookmark(entry('shared', NEWS), false);
    expect(helper.getBookmarkedItems()).toEqual([]);
  });

  describe('data of older versions', () => {
    it('leaves a single-feed card as it is', () => {
      saveOld(PODCAST, entry('p1', PODCAST));
      saveOldProgress(PODCAST, 90);
      const before = dump();

      const helper = new StorageHelper([PODCAST]);
      expect(dump()).toEqual(before);
      expect(titles(helper)).toEqual(['Title p1']);
      expect(helper.getAudioProgress(AUDIO, PODCAST)?.currentTime).toBe(90);
    });

    it('moves a multi-feed card to its feeds, and changes nothing on the next start', () => {
      saveOld(BOTH, entry('p1', PODCAST));
      saveOld(BOTH, entry('n1', NEWS));
      saveOldProgress(BOTH, 90);

      const helper = new StorageHelper([PODCAST, NEWS]);
      expect(helper.isBookmarked(entry('p1', PODCAST))).toBe(true);
      expect(titles(helper)).toEqual(['Title n1', 'Title p1']);
      expect(helper.getAudioProgress(AUDIO, PODCAST)?.currentTime).toBe(90);

      const after = dump();
      expect(Object.keys(after).filter((key) => key.includes(','))).toEqual([]);
      expect(titles(new StorageHelper([PODCAST, NEWS]))).toEqual(['Title n1', 'Title p1']);
      expect(dump()).toEqual(after);
    });

    it('moves the data whichever card starts first', () => {
      saveOld(BOTH, entry('p1', PODCAST));
      new StorageHelper(['sensor.other']);

      expect(titles(new StorageHelper([PODCAST]))).toEqual(['Title p1']);
    });

    it('merges a feed used in two cards and keeps the furthest progress', () => {
      saveOld(PODCAST, entry('p1', PODCAST));
      saveOld(BOTH, entry('p1', PODCAST));
      saveOld(BOTH, entry('p2', PODCAST));
      saveOldProgress(PODCAST, 30);
      saveOldProgress(BOTH, 90);

      const single = new StorageHelper([PODCAST]);
      expect(titles(single)).toEqual(['Title p1', 'Title p2']);
      expect(single.getAudioProgress(AUDIO, PODCAST)?.currentTime).toBe(90);

      saveOldProgress(`${PODCAST},sensor.zoo`, 0, true);
      expect(new StorageHelper([PODCAST]).getAudioProgress(AUDIO, PODCAST)?.completed).toBe(true);
      saveOldProgress(BOTH, 200);
      expect(new StorageHelper([PODCAST]).getAudioProgress(AUDIO, PODCAST)?.completed).toBe(true);
    });

    it('keeps and still shows what does not fit while the storage is full', () => {
      saveOld(BOTH, entry('p1', PODCAST));
      saveOldProgress(BOTH, 90);
      const before = dump();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const full = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });

      const helper = new StorageHelper([PODCAST]);
      expect(dump()).toEqual(before);
      expect(helper.isBookmarked(entry('p1', PODCAST))).toBe(true);
      expect(titles(helper)).toEqual(['Title p1']);
      expect(titles(new StorageHelper([NEWS]))).toEqual([]);
      expect(helper.getAudioProgress(AUDIO, PODCAST)?.currentTime).toBe(90);
      expect(helper.setBookmark(entry('p2', PODCAST), true)).toBe(false);

      full.mockRestore();
      vi.mocked(console.error).mockRestore();
      expect(titles(new StorageHelper([PODCAST]))).toEqual(['Title p1']);
      expect(Object.keys(dump()).filter((key) => key.includes(','))).toEqual([]);
    });

    it('keeps the bookmark of an entry without id and date, and only of that entry', () => {
      const one = { title: 'Status one', link: 'https://example.com/status' } as FeedEntry;
      const two = { title: 'Status two', link: 'https://example.com/status' } as FeedEntry;
      const bare = { title: 'Road closed', summary: 'Main street' } as FeedEntry;
      saveOld(NEWS, two, 'https://example.com/status|undefined');
      saveOld(NEWS, bare, 'undefined|undefined');

      const helper = new StorageHelper([NEWS]);
      expect(helper.isBookmarked(two)).toBe(true);
      expect(helper.isBookmarked(bare)).toBe(true);
      expect(helper.isBookmarked(one)).toBe(false);
      expect(titles(helper)).toEqual(['Road closed', 'Status two']);
    });
  });
});
