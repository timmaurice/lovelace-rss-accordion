import { FeedEntry, AudioProgress } from './types';

type StoredKind = 'bookmark' | 'progress';

/** Kind, owner and key. The owner is an entity id, or the comma-joined list older versions used. */
const STORAGE_KEY = /^rss-accordion-(bookmark|progress)-([^-]+)-(.+)$/s;

const storageKey = (kind: StoredKind, owner: string, key: string): string => `rss-accordion-${kind}-${owner}-${key}`;

function storedKeys(): { name: string; kind: StoredKind; owner: string; key: string }[] {
  const names = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '');
  return names.flatMap((name) => {
    const match = STORAGE_KEY.exec(name);
    return match ? [{ name, kind: match[1] as StoredKind, owner: match[2], key: match[3] }] : [];
  });
}

const playedUpTo = (progress: AudioProgress): number => (progress.completed ? Infinity : progress.currentTime);

/** Bookmarks and audio progress of a card's feeds, stored per feed so that they survive changes to the card. */
export class StorageHelper {
  /** Entity lists whose data could not be moved yet, because the storage is full. */
  private readonly _unmigrated: string[];

  constructor(private readonly _entities: string[]) {
    this._unmigrated = this._migrate().filter((list) => list.split(',').some((id) => _entities.includes(id)));
  }

  /**
   * Moves what older versions saved under a card's whole entity list to the single feeds, and
   * bookmarks of undated entries to their current key. The old copy is removed only after the
   * new one is written, so whatever fails here is still there on the next start.
   * @returns The entity lists that still hold data.
   */
  private _migrate(): string[] {
    const remaining = new Set<string>();
    try {
      for (const { name, kind, owner, key } of storedKeys()) {
        const isList = owner.includes(',');
        if (!isList && !(kind === 'bookmark' && /\|(undefined|null)?$/.test(key))) continue;
        try {
          const value = localStorage.getItem(name) as string;
          const data = JSON.parse(value);
          const isBookmark = kind === 'bookmark';
          // Progress never recorded its feed, so every feed of the list gets a copy.
          const owners = isBookmark && data.source_entity_id ? [data.source_entity_id] : owner.split(',');
          const targets = owners
            .filter((id: string) => id)
            .map((id: string) => storageKey(kind, id, isBookmark ? this.getBookmarkKey(data) : key));
          if (targets.length === 0 || targets.includes(name)) continue;

          for (const target of targets) {
            const existing = localStorage.getItem(target);
            if (existing === null || (!isBookmark && playedUpTo(data) > playedUpTo(JSON.parse(existing)))) {
              localStorage.setItem(target, value);
            }
          }
          localStorage.removeItem(name);
        } catch (e) {
          console.error(`Error migrating ${name} in localStorage`, e);
          if (isList) remaining.add(owner);
        }
      }
    } catch (e) {
      console.error('Error reading localStorage', e);
    }
    return [...remaining];
  }

  /** Where to look for an entry's data: its own feed, then the card's others, as feeds can share entries. */
  private _owners(entityId?: string): string[] {
    return [...new Set([...(entityId ? [entityId] : []), ...this._entities, ...this._unmigrated])];
  }

  // --- Audio Progress Methods ---

  public getAudioProgress(audioUrl: string, entityId?: string): AudioProgress | null {
    try {
      for (const owner of this._owners(entityId)) {
        const data = localStorage.getItem(storageKey('progress', owner, audioUrl));
        if (data) return JSON.parse(data);
      }
    } catch (e) {
      console.error('Error reading audio progress from localStorage', e);
    }
    return null;
  }

  public setAudioProgress(audioUrl: string, progress: AudioProgress, entityId?: string): void {
    try {
      localStorage.setItem(storageKey('progress', this._owners(entityId)[0], audioUrl), JSON.stringify(progress));
    } catch (e) {
      console.error('Error saving audio progress to localStorage', e);
    }
  }

  // --- Bookmark Methods ---

  public getBookmarkKey(item: FeedEntry): string {
    // The GUID when the feed sends one: status feeds link every entry to one page,
    // and Atom entries often carry `updated` only.
    if (typeof item.id === 'string' && item.id) return item.id;
    const date = item.published ?? item.updated;
    const key = `${item.link}|${date}`;
    if (date) return key;
    // Without a date the link alone does not tell entries apart, and without a link nothing would.
    return item.link ? `${key}|${item.title}` : `${key}|${item.title}|${item.summary ?? ''}`;
  }

  /** Every place an entry's bookmark can be, including the key from before entries were keyed by id. */
  private _bookmarkStorageKeys(item: FeedEntry): string[] {
    const keys = [this.getBookmarkKey(item), `${item.link}|${item.published}`];
    return this._owners(item.source_entity_id).flatMap((owner) =>
      keys.map((key) => storageKey('bookmark', owner, key)),
    );
  }

  public isBookmarked(item: FeedEntry): boolean {
    try {
      return this._bookmarkStorageKeys(item).some((key) => localStorage.getItem(key) !== null);
    } catch (e) {
      // Blocked site data throws on every access; render the item unbookmarked.
      console.error('Error reading bookmark from localStorage', e);
      return false;
    }
  }

  /** @returns Whether the change was saved; false when the storage is full or blocked. */
  public setBookmark(item: FeedEntry, bookmarked: boolean): boolean {
    const keys = this._bookmarkStorageKeys(item);
    try {
      if (bookmarked) {
        localStorage.setItem(keys[0], JSON.stringify(item));
      } else {
        keys.forEach((key) => localStorage.removeItem(key));
      }
      return true;
    } catch (e) {
      console.error('Error saving bookmark to localStorage', e);
      return false;
    }
  }

  public getBookmarkedItems(): FeedEntry[] {
    const bookmarks: FeedEntry[] = [];
    try {
      const owners = this._owners();
      for (const { name, kind, owner } of storedKeys()) {
        if (kind !== 'bookmark' || !owners.includes(owner)) continue;
        try {
          const item: FeedEntry = JSON.parse(localStorage.getItem(name) as string);
          if (!owner.includes(',')) item.source_entity_id = owner;
          if (!item.source_entity_id || this._entities.includes(item.source_entity_id)) bookmarks.push(item);
        } catch (e) {
          console.error(`Error parsing bookmarked item from localStorage for key: ${name}`, e);
        }
      }
    } catch (e) {
      console.error('Error reading bookmarks from localStorage', e);
    }
    return bookmarks;
  }
}
