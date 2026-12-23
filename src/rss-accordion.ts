import { LitElement, TemplateResult, html, css, render, unsafeCSS } from 'lit';
import { property, state } from 'lit/decorators.js';
import { styleMap } from 'lit/directives/style-map.js';
import { repeat } from 'lit/directives/repeat.js';
import {
  EntityNameItem,
  HassEntity,
  HomeAssistant,
  LovelaceCardConfig,
  LovelaceCard,
  LovelaceCardEditor,
  RssAccordionConfig,
  FeedEntry,
  LovelaceGridOptions,
} from './types.js';
import { localize } from './localize';
import { isSafeUrl, sanitizeHtml } from './sanitize';
import {
  compareItemsNewestFirst,
  feedEntries,
  fireEvent,
  formatDate,
  formatDuration,
  hasReadableText,
  itemDate,
  openBehavior,
  truncate,
} from './utils';
import { StorageHelper } from './storage-helper.js';
import { PROGRESS_SAVE_INTERVAL_MS, PlaybackState, getBrowserAudioPlayer } from './audio-player';
import { mediaPlayerAvailable, mediaPlayerCanSeek, mediaPlayerState } from './media-player-target';
import styles from './styles/card.styles.scss';

const ELEMENT_NAME = 'rss-accordion';
const EDITOR_ELEMENT_NAME = `${ELEMENT_NAME}-editor`;

declare global {
  interface Window {
    customCards?: {
      type: string;
      name: string;
      description: string;
      documentationURL: string;
      preview?: boolean;
      getEntitySuggestion?: (hass: HomeAssistant, entityId: string) => { config: Record<string, unknown> } | null;
    }[];
  }
}

interface LovelaceCardHelpers {
  createCardElement(config: LovelaceCardConfig): Promise<LovelaceCard>;
}

interface CustomWindow extends Window {
  loadCardHelpers?: () => Promise<LovelaceCardHelpers>;
}

/**
 * Whether an entity carries something this card can read as feed entries.
 *
 * A module function rather than a method, because the card picker asks the same
 * question from a static context. Asking it two different ways is what let the
 * picker preview an entity the card then refuses to read: it tested the feed
 * attributes for truthiness where rendering requires an array, so an `items`
 * that was a scalar or an object became the preview entity and the user's first
 * sight of the card was "Entity has no feed entries".
 *
 * An `event.*` entity is a feed of one and carries its item in its own
 * attributes rather than in a list, so it is admitted on its domain.
 */
function hasFeedAttribute(states: HomeAssistant['states'] | undefined, entityId: string): boolean {
  return entityId.startsWith('event.') || feedEntries(states?.[entityId]) !== undefined;
}

/**
 * The attribution every feedparser sensor carries, the original
 * custom-components/feedparser as well as the fork. It marks the sensor where
 * the entity registry cannot: a YAML sensor from before the fork gave them a
 * unique_id has no registry entry, so no `platform` to go by.
 */
const FEEDPARSER_ATTRIBUTION = 'Data retrieved using RSS feedparser';

/** The event type of the `event.*` entities Home Assistant's own feedreader creates. */
const FEEDREADER_EVENT_TYPE = 'feedreader';

/**
 * How the card names an entity: device, then entity - the default Home
 * Assistant's own cards compose names from. An entity that takes its device's
 * name comes out as just that name, not as the name twice.
 */
const ENTITY_NAME: EntityNameItem[] = [{ type: 'device' }, { type: 'entity' }];

/**
 * Options the picker's stub config and its per-entity suggestion share, so a
 * suggested card previews as the card the picker would otherwise add.
 */
const DEFAULT_CARD_OPTIONS = { max_items: 5 } as const;

/**
 * Whether the card picker should suggest this card for an entity.
 *
 * Narrower than `hasFeedAttribute` on purpose: the card can read any sensor
 * with a list of entries and any `event.*` entity, but the suggestion panel is
 * only useful while it stays short, so only entities that clearly are feeds
 * get it - feedparser sensors that carry entries, and feedreader's events.
 */
function isSuggestedFeed(hass: HomeAssistant, entityId: string): boolean {
  const platform = hass.entities?.[entityId]?.platform;
  const attributes = hass.states?.[entityId]?.attributes;

  if (entityId.startsWith('event.')) {
    const eventTypes = attributes?.event_types;
    return (
      platform === FEEDREADER_EVENT_TYPE || (Array.isArray(eventTypes) && eventTypes.includes(FEEDREADER_EVENT_TYPE))
    );
  }

  const isFeedparser = platform === 'feedparser' || attributes?.attribution === FEEDPARSER_ATTRIBUTION;
  return isFeedparser && hasFeedAttribute(hass.states, entityId);
}

type LovelaceCardConstructor = {
  new (): LovelaceCard;
  getConfigElement(): Promise<LovelaceCardEditor>;
};

export class RssAccordion extends LitElement implements LovelaceCard {
  @property({ attribute: false }) public hass!: HomeAssistant;
  @state() private _config!: RssAccordionConfig;
  @state() private _showOnlyBookmarks = false;
  @state() private _isDescriptionExpanded = false;
  /**
   * The channel image URL that failed to load, if one has.
   *
   * Held as the URL rather than as a flag so that a channel which later offers
   * a different picture starts out trusted again, and held in state rather than
   * written onto the DOM because the class it suppresses is one lit owns.
   */
  @state() private _failedChannelImage?: string;
  @state() private _entities: string[] = [];
  @state() private _scrub?: { url: string; value: number };
  private _resizeObserver?: ResizeObserver;
  /** The audio URLs on screen, with the feed each belongs to. */
  private _renderedAudioUrls = new Map<string, string | undefined>();
  private _targetTicker?: number;
  private _lastTargetSave?: number;
  private _pendingTargetSeek?: { url: string; position: number; until: number };
  // Some players advertise SEEK without implementing it (e.g. the demo players).
  private _seekFailedOn?: string;
  private _targetStartedAt?: { url: string; at: number };
  // Completion only counts once the episode was seen mid-way, not from a stale position.
  private _targetSeenMidway = new Set<string>();
  /**
   * Which items the user expanded, by item key rather than by position. The
   * feed reorders and grows underneath the card, so a positional flag would
   * hand the open panel to whatever entry moved into that slot.
   */
  private _openKeys = new Set<string>();
  /** Keys already rendered once, so `open_behavior: all` can expand new arrivals. */
  private _seenKeys = new Set<string>();
  /** Whether `open_behavior: latest` has opened its item yet. */
  private _latestOpened = false;
  private _storageHelper!: StorageHelper;
  private _refreshTimer?: number;
  /** When Home Assistant last wrote each entity, as of this card's last turn to refresh it. */
  private _lastReported = new Map<string, string | undefined>();

  public setConfig(config: RssAccordionConfig): void {
    if (!config || (!config.entity && (!config.entities || config.entities.length === 0))) {
      throw new Error('You need to define an entity or a list of entities');
    }
    this._config = config;

    if (config.entities && config.entities.length > 0) {
      this._entities = [...config.entities];
    } else if (config.entity) {
      this._entities = [config.entity];
    } else {
      this._entities = [];
    }

    this._storageHelper = new StorageHelper(this._entities);

    this._startRefreshTimer();
  }

  public static async getConfigElement(): Promise<LovelaceCardEditor> {
    // Ensure that the required Home Assistant components are loaded before creating the editor
    // by loading a core editor that uses them. `loadCardHelpers` has been there since
    // Home Assistant 2023.4, but the editor renders `ha-input`, which arrived in 2026.4 -
    // that is the minimum this card documents in the README and in `hacs.json`.
    const loadHelpers = (window as CustomWindow).loadCardHelpers;
    if (!loadHelpers) {
      throw new Error('This card requires Home Assistant 2026.4+ and `loadCardHelpers` is not available.');
    }
    const helpers = await loadHelpers();
    // This is a trick to load the editor dependencies (e.g., ha-entity-picker)
    // by creating an instance of an entities card and triggering its editor to load.
    const entitiesCard = await helpers.createCardElement({ type: 'entities', entities: [] });
    await (entitiesCard.constructor as LovelaceCardConstructor).getConfigElement();

    await import('./editor.js');
    return document.createElement(EDITOR_ELEMENT_NAME) as LovelaceCardEditor;
  }

  /**
   * Picks a real feed entity for the card picker preview. A placeholder id only
   * ever renders as "Entity not found", which tells the user nothing about the
   * card.
   */
  public static getStubConfig(hass?: HomeAssistant, entities?: string[]): Record<string, unknown> {
    const candidates = entities?.length ? entities : Object.keys(hass?.states ?? {});
    const feedEntity = candidates.find((entityId) => hasFeedAttribute(hass?.states, entityId));

    return {
      entity: feedEntity ?? 'sensor.your_rss_feed_sensor',
      ...DEFAULT_CARD_OPTIONS,
    };
  }

  public getCardSize(): number {
    if (!this.hass || this._entities.length === 0) {
      return 1;
    }

    const allItems = this._getAllDisplayableItems();
    const numItems = allItems.length;
    const maxItems = this._config.max_items ?? numItems;
    const displayItems = Math.min(numItems, maxItems);

    let size = (this._config.title ? 1 : 0) + (displayItems || 1);

    const stateObj = this._entities.length > 0 ? this.hass.states[this._entities[0]] : undefined;
    const channel = stateObj?.attributes.channel as Record<string, unknown> | undefined;

    if (this._shouldRenderChannelInfo(channel)) {
      size += 2; // Add 2 for the channel info block
    }

    return size;
  }

  /**
   * The sections-view sizing API.
   *
   * An instance method, not a static one: `hui-card` reads it off the card
   * element it created (`if (this._element.getGridOptions)`), so a static
   * method is never found and the card falls back to the default sizing.
   */
  public getGridOptions(): LovelaceGridOptions {
    return { columns: 'full', min_columns: 6, rows: 'auto', min_rows: 1 };
  }

  public connectedCallback(): void {
    super.connectedCallback();
    // Using ResizeObserver is more performant than a window resize event listener
    // as it only triggers when the element's size actually changes.
    if (!this._resizeObserver) {
      this._resizeObserver = new ResizeObserver(() => this._handleResize());
    }
    this._resizeObserver.observe(this);
    this._startRefreshTimer();
    getBrowserAudioPlayer().addEventListener('change', this._onPlayerChange);
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
    }
    this._stopRefreshTimer();
    this._stopTargetTicker();
    // Playback is left running on purpose: it lives in the shared player, not the card.
    getBrowserAudioPlayer().removeEventListener('change', this._onPlayerChange);
  }

  private _startRefreshTimer(): void {
    this._stopRefreshTimer();

    this._lastReported.clear();

    if (this.isConnected && this._config?.refresh_interval && this._config.refresh_interval > 0) {
      this._refreshTimer = window.setInterval(
        () => {
          this._refreshEntities();
        },
        this._config.refresh_interval * 60 * 1000,
      ); // Convert minutes to milliseconds
    }
  }

  private _stopRefreshTimer(): void {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = undefined;
    }
  }

  private async _refreshEntities(): Promise<void> {
    if (!this.hass || document.hidden) return;

    try {
      await Promise.all(this._entities.map((entityId) => this._refreshEntity(entityId)));
    } catch (err) {
      console.error('Failed to refresh RSS feed entities:', err);
    }
  }

  /** Refreshes a feed, unless another screen or the integration itself did since this card's last turn. */
  private async _refreshEntity(entityId: string): Promise<void> {
    const seen = this._lastReported.get(entityId);
    const reported = seen && (await this._fetchLastReported(entityId));
    if (reported && reported !== seen) {
      this._lastReported.set(entityId, reported);
      return;
    }
    await this.hass.callService('homeassistant', 'update_entity', { entity_id: entityId });
    this._lastReported.set(entityId, await this._fetchLastReported(entityId));
  }

  /**
   * When Home Assistant last wrote an entity, also if nothing changed. It takes a template to
   * read: such a write moves neither `last_updated` nor the answer of the states API.
   */
  private _fetchLastReported(entityId: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      const subscription = this.hass.connection.subscribeMessage<{ result: string }>(
        ({ result }) => {
          resolve(result);
          subscription.then((unsubscribe) => unsubscribe()).catch(() => undefined);
        },
        {
          type: 'render_template',
          template: '{{ states[entity_id].last_reported }}',
          variables: { entity_id: entityId },
        },
      );
      subscription.catch(() => resolve(undefined));
    });
  }

  private _handleResize(): void {
    this.shadowRoot?.querySelectorAll<HTMLDetailsElement>('.accordion-item[open]').forEach((details) => {
      void this._measureOpenPanel(details, false);
    });
  }

  /**
   * Measures an open panel and writes the measurement onto its inline
   * `max-height`.
   *
   * This is the only place a panel height is calculated. Every caller has to
   * wait for the same thing: an `<img>` that has not loaded yet has no
   * intrinsic size, so it contributes nothing to `scrollHeight`. Measuring
   * before it arrives pins the panel to its pre-image height and leaves the
   * picture clipped, and nothing measures it again afterwards.
   *
   * @param animate Whether the height change may animate. Opening a panel by
   *   hand should; a re-measure the user did not ask for - after a re-render or
   *   a resize - should not.
   */
  private async _measureOpenPanel(details: HTMLDetailsElement, animate: boolean): Promise<void> {
    const content = details.querySelector<HTMLElement>('.accordion-content');
    if (!content) return;

    const images = Array.from(content.querySelectorAll('img'));
    const imagesToLoad = images.filter((img) => !img.complete);

    if (imagesToLoad.length > 0) {
      details.classList.add('loading');
      await Promise.all(
        imagesToLoad.map(
          (img) =>
            new Promise((resolve) => {
              img.addEventListener('load', resolve, { once: true });
              img.addEventListener('error', resolve, { once: true }); // Also resolve on error
            }),
        ),
      );
      details.classList.remove('loading');
    }

    // Waiting for an image takes time, and the user may have collapsed the
    // panel in the meantime. `_openKeys` is the authority here and the `open`
    // attribute is not: a close leaves that attribute in place until its
    // animation finishes, so measuring on it would re-open what the user just
    // shut.
    const key = details.dataset.key;
    if (key !== undefined && !this._openKeys.has(key)) return;

    if (!animate) {
      content.style.transition = 'none';
    }

    // Use requestAnimationFrame to ensure the browser has painted the final content
    // (with loaded images) before we measure its height.
    requestAnimationFrame(() => {
      content.style.maxHeight = `${content.scrollHeight}px`;
      if (!animate) {
        // Restored a frame later, so the height lands while the transition is
        // still off. The stylesheet owns the real value - the inline property
        // is only ever this override - so it is removed rather than restored
        // from a snapshot that a second, overlapping measure could poison.
        requestAnimationFrame(() => content.style.removeProperty('transition'));
      }
    });
  }

  protected shouldUpdate(changedProperties: Map<string | number | symbol, unknown>): boolean {
    if (changedProperties.has('_config')) {
      return true;
    }

    const oldHass = changedProperties.get('hass') as HomeAssistant | undefined;

    // Check if any of the entities that this card uses has changed, or if the language has changed.
    if (oldHass) {
      let entitiesChanged = false;
      for (const entityId of this._entities) {
        if (oldHass.states[entityId] !== this.hass.states[entityId]) {
          entitiesChanged = true;
          break;
        }
      }

      const target = this._config.audio_target;
      if (target && oldHass.states[target] !== this.hass.states[target]) {
        entitiesChanged = true;
      }

      // Home Assistant builds a new formatEntityName whenever the entity, device,
      // area or floor registry changes, so a new one means a name may have changed.
      if (
        entitiesChanged ||
        oldHass.language !== this.hass.language ||
        oldHass.formatEntityName !== this.hass.formatEntityName
      ) {
        return true;
      }
      return false; // All other hass changes are ignored
    }

    return true; // First render
  }

  /**
   * Re-applies the expanded state after a re-render.
   *
   * Items are rendered keyed, so an entry keeps its own DOM node when the feed
   * reorders. What this adds is the state for nodes lit had to rebuild (an item
   * that left the feed and came back) and a fresh height measurement, because
   * the panel content may have changed since the inline `max-height` was set.
   */
  protected updated(changedProperties: Map<string | number | symbol, unknown>): void {
    super.updated(changedProperties);

    // hass can arrive before setConfig does, and there is nothing here that
    // means anything without a config - render() has already bailed out, so
    // there is not even any DOM to re-apply state to.
    if (!this._config) return;

    this._renderAudio();
    this._syncTarget();

    const openAll = openBehavior(this._config) === 'all';
    this._pruneKeys();
    this._enforceSingleOpen();

    this.shadowRoot?.querySelectorAll<HTMLDetailsElement>('.accordion-item').forEach((details) => {
      // Every item carries a data-key, and getBookmarkKey never answers with an
      // empty string, so this narrows the type and nothing else.
      const key = details.dataset.key;
      if (key === undefined) return;

      const isNewItem = !this._seenKeys.has(key);
      this._seenKeys.add(key);

      if (openAll && isNewItem) {
        void this._openAccordion(details);
        return;
      }

      const content = details.querySelector<HTMLElement>('.accordion-content');
      if (!content) return;

      if (this._openKeys.has(key)) {
        details.setAttribute('open', '');
        // The height is re-measured, not carried over: a recycled node would
        // otherwise clip or overshoot the new content. Through the same path as
        // opening by hand, so a body that re-rendered around an uncached image
        // is measured once that image is there and not at its height without.
        void this._measureOpenPanel(details, false);
      } else if (details.open && !details.classList.contains('closing')) {
        // A panel that is already animating shut is left to finish. Its key is
        // gone from _openKeys the moment the user clicks, so this branch would
        // otherwise catch it mid-transition and drop the open attribute at
        // once - the panel would vanish rather than collapse, on nothing more
        // than a feed update landing during the animation.
        details.removeAttribute('open');
        content.style.maxHeight = '0px';
      }
    });

    // Not in firstUpdated: after an HA restart the feed can still be empty on the
    // first render, and the latest item has to open once the entries arrive.
    if (openBehavior(this._config) === 'latest' && !this._latestOpened) {
      // A timeout of 0 lets the DOM settle before the panel is measured.
      setTimeout(() => {
        const firstItem = this.shadowRoot?.querySelector<HTMLDetailsElement>('.accordion-item');
        if (!firstItem || this._latestOpened) return;
        this._latestOpened = true;
        if (!firstItem.open) void this._openAccordion(firstItem);
      }, 0);
    }
  }

  /**
   * Forgets the keys of entries the feed no longer offers.
   *
   * Both sets only ever grew. On a card left on a dashboard for weeks that is a
   * slow leak, and it is wrong as well as untidy: an entry that scrolled out of
   * the feed while it was open came back open when the feed offered it again,
   * even under `open_behavior: 'none'`, because its key was still in
   * `_openKeys` and `updated()` re-applies whatever it finds there.
   *
   * Measured against everything the card could display rather than against what
   * it currently shows, so that hiding entries behind the bookmark filter or
   * past `max_items` does not count as leaving. An empty feed prunes nothing:
   * an entity that is briefly unavailable is not the feed dropping every entry
   * it ever had.
   */
  private _pruneKeys(): void {
    const displayable = this._getAllDisplayableItems();
    if (displayable.length === 0) return;

    const live = new Set(displayable.map((item) => this._storageHelper.getBookmarkKey(item)));
    for (const keys of [this._openKeys, this._seenKeys]) {
      for (const key of keys) {
        if (!live.has(key)) keys.delete(key);
      }
    }
  }

  /**
   * Drops every open key but the newest when the config allows one panel.
   *
   * `_openAccordion` collapses the panels it can see, which is not all of them:
   * an item the bookmark filter hides is not in the DOM, so its key stays
   * behind and re-opens it when the filter comes off - two panels open where
   * the config says one. A config edit from `allow_multiple: true` leaves the
   * same surplus behind.
   *
   * The survivor is the most recently opened, which is why `_openAccordion`
   * re-inserts rather than adds: the user's last choice is the one they can
   * still see, and taking it away instead would be the visible surprise.
   */
  private _enforceSingleOpen(): void {
    if (this._config.allow_multiple || openBehavior(this._config) === 'all' || this._openKeys.size <= 1) {
      return;
    }

    const keys = [...this._openKeys];
    this._openKeys = new Set([keys[keys.length - 1]]);
  }

  private async _onSummaryClick(e: MouseEvent): Promise<void> {
    const target = e.target as Element;
    // If the click is on the link itself, or a child of the link, let the browser handle it.
    if (target.closest && target.closest('a.title-link')) {
      return;
    }

    e.preventDefault();

    const details = (e.currentTarget as HTMLElement).closest<HTMLDetailsElement>('.accordion-item');
    if (!details) return;

    if (details.open) {
      this._closeAccordion(details);
    } else {
      await this._openAccordion(details);
    }
  }

  private _closeAccordion(details: HTMLDetailsElement): void {
    details.classList.remove('loading'); // Ensure loading class is removed on close
    const key = details.dataset.key;
    if (key) {
      this._openKeys.delete(key);
    }
    const content = details.querySelector<HTMLElement>('.accordion-content');
    if (!content) return;

    // A panel still waiting for its image was never measured, so it is already
    // at zero: nothing animates, no transitionend fires, and it would stay open.
    if (getComputedStyle(content).maxHeight === '0px') {
      details.removeAttribute('open');
      return;
    }

    content.style.maxHeight = '0px';

    // Marks the panel as mid-animation, so a re-render arriving before the
    // transition ends does not finish the job early.
    details.classList.add('closing');

    const onTransitionEnd = (): void => {
      details.classList.remove('closing');
      details.removeAttribute('open');
      content.removeEventListener('transitionend', onTransitionEnd);
    };
    content.addEventListener('transitionend', onTransitionEnd);
  }

  private async _openAccordion(details: HTMLDetailsElement): Promise<void> {
    const content = details.querySelector<HTMLElement>('.accordion-content');
    if (!content) return;

    if (!this._config.allow_multiple && openBehavior(this._config) !== 'all') {
      this.shadowRoot?.querySelectorAll<HTMLDetailsElement>('.accordion-item[open]').forEach((openDetails) => {
        if (openDetails !== details) {
          this._closeAccordion(openDetails);
        }
      });
    }

    // Re-opening overrules a close that has not finished, and clears the mark
    // in the case where no transition ever ran to clear it.
    details.classList.remove('closing');
    details.setAttribute('open', '');
    const key = details.dataset.key;
    if (key) {
      // Re-inserted rather than added, so the set stays ordered oldest first -
      // which is what single-open enforcement reads to find the newest.
      this._openKeys.delete(key);
      this._openKeys.add(key);
    }

    await this._measureOpenPanel(details, true);
  }

  // --- Audio ---

  private _lastPlayerUrl?: string;

  private readonly _onPlayerChange = (): void => {
    if (this._config?.audio_target) return;
    const { url, playing } = getBrowserAudioPlayer().state;
    const previous = this._lastPlayerUrl;
    this._lastPlayerUrl = url;
    if ((url && this._renderedAudioUrls.has(url)) || (previous && this._renderedAudioUrls.has(previous))) {
      // A running episode reports several times a second, and only its own controls move.
      if (playing && url === previous) this._renderAudio(url);
      else this.requestUpdate();
    }
  };

  private _targetStateObj(): HassEntity | undefined {
    const target = this._config?.audio_target;
    return target ? this.hass?.states[target] : undefined;
  }

  private _playbackFor(
    url: string,
    entityId?: string,
  ): PlaybackState & { active: boolean; canSeek: boolean; available: boolean } {
    const target = this._config.audio_target;
    const stateObj = this._targetStateObj();
    const current = target ? mediaPlayerState(stateObj) : getBrowserAudioPlayer().state;
    const available = target ? mediaPlayerAvailable(stateObj) : true;

    if (current.url === url) {
      return {
        ...current,
        active: true,
        available,
        canSeek: available && (target ? this._targetCanSeek() : true),
      };
    }

    const progress = this._storageHelper.getAudioProgress(url, entityId);
    return {
      url,
      playing: false,
      position: progress && !progress.completed ? progress.currentTime : 0,
      duration: progress?.duration ?? 0,
      active: false,
      available,
      canSeek: false,
    };
  }

  private _togglePlay(item: FeedEntry, url: string): void {
    if (this._playbackFor(url).playing) {
      this._pauseEpisode();
    } else {
      this._playEpisode(item, url);
    }
  }

  private _playEpisode(item: FeedEntry, url: string): void {
    const { image } = item;
    const track = {
      url,
      title: item.title?.trim() || localize(this.hass, 'component.rss-accordion.card.untitled'),
      artist: this._getItemSourceName(item) || undefined,
      artwork: isSafeUrl(image, true) ? image : undefined,
      storage: this._storageHelper,
      entityId: item.source_entity_id,
    };

    if (!this._config.audio_target) {
      void getBrowserAudioPlayer().play(track);
      return;
    }

    const stateObj = this._targetStateObj();
    if (mediaPlayerState(stateObj).url === url && stateObj?.state === 'paused') {
      this._callTarget('media_play');
      return;
    }

    // Seek once the speaker reports the episode as playing.
    const progress = this._storageHelper.getAudioProgress(url, item.source_entity_id);
    this._pendingTargetSeek =
      progress && !progress.completed && progress.currentTime > 0
        ? { url, position: progress.currentTime, until: Date.now() + 30_000 }
        : undefined;
    this._lastTargetSave = undefined;
    this._targetStartedAt = { url, at: Date.now() };
    this._targetSeenMidway.delete(url);
    this._callTarget('play_media', {
      media_content_id: url,
      media_content_type: 'music',
      extra: { title: track.title, ...(track.artwork ? { thumb: track.artwork } : {}) },
    });
  }

  private _pauseEpisode(): void {
    if (this._config.audio_target) {
      this._callTarget('media_pause');
    } else {
      getBrowserAudioPlayer().pause();
    }
  }

  private _seekEpisode(url: string, seconds: number): void {
    const playback = this._playbackFor(url);
    if (!playback.active || !playback.canSeek) return;
    const position = Math.max(0, playback.duration ? Math.min(seconds, playback.duration) : seconds);

    if (this._config.audio_target) {
      this._seekTarget(position, true);
    } else {
      getBrowserAudioPlayer().seek(position);
    }
  }

  private _skipEpisode(url: string, delta: number): void {
    this._seekEpisode(url, this._playbackFor(url).position + delta);
  }

  private _onSeekInput(e: Event, url: string): void {
    this._scrub = { url, value: Number((e.target as HTMLInputElement).value) };
  }

  private _onSeekChange(e: Event, url: string): void {
    this._scrub = undefined;
    this._seekEpisode(url, Number((e.target as HTMLInputElement).value));
  }

  private _callTarget(service: string, data: Record<string, unknown> = {}, notifyOnError = true): Promise<boolean> {
    const entityId = this._config.audio_target;
    if (!entityId || !this.hass) return Promise.resolve(false);
    return this.hass
      .callService('media_player', service, { entity_id: entityId, ...data }, undefined, notifyOnError)
      .then(() => true)
      .catch((err: unknown) => {
        console.error(`rss-accordion: media_player.${service} on ${entityId} failed`, err);
        return false;
      });
  }

  private _targetCanSeek(): boolean {
    const target = this._config.audio_target;
    return !!target && this._seekFailedOn !== target && mediaPlayerCanSeek(this._targetStateObj());
  }

  /** Only a seek the user asked for may raise HA's error toast. */
  private _seekTarget(position: number, userInitiated: boolean): void {
    const target = this._config.audio_target;
    void this._callTarget('media_seek', { seek_position: position }, userInitiated).then((ok) => {
      if (!ok && target) {
        this._seekFailedOn = target;
        this.requestUpdate();
      }
    });
  }

  private _syncTarget(): void {
    const stateObj = this._targetStateObj();
    const current = mediaPlayerState(stateObj);

    const pending = this._pendingTargetSeek;
    if (pending && Date.now() > pending.until) {
      this._pendingTargetSeek = undefined;
    } else if (pending && current.url === pending.url && current.playing) {
      this._pendingTargetSeek = undefined;
      if (this._targetCanSeek() && current.position < pending.position - 2) {
        this._seekTarget(pending.position, false);
        this._lastTargetSave = Date.now();
      }
    }

    const ours = !!current.url && this._renderedAudioUrls.has(current.url);
    if (this._config.audio_target && ours && current.playing && this.isConnected) {
      this._startTargetTicker();
    } else {
      this._stopTargetTicker();
    }
  }

  private _startTargetTicker(): void {
    if (this._targetTicker !== undefined) return;
    this._targetTicker = window.setInterval(() => {
      this._saveTargetProgress();
      this._renderAudio(mediaPlayerState(this._targetStateObj()).url);
    }, 1000);
  }

  private _stopTargetTicker(): void {
    if (this._targetTicker !== undefined) {
      clearInterval(this._targetTicker);
      this._targetTicker = undefined;
    }
  }

  private _saveTargetProgress(): void {
    const stateObj = this._targetStateObj();
    const current = mediaPlayerState(stateObj);
    const url = current.url;
    if (!url || !current.playing || !this._renderedAudioUrls.has(url)) return;

    // Right after play_media a speaker may still report the previous media's position.
    const reportedAt = Date.parse(stateObj?.attributes.media_position_updated_at as string);
    const started = this._targetStartedAt;
    if (started?.url === url && !(reportedAt >= started.at)) return;
    if (current.duration && Number(stateObj?.attributes.media_position) > current.duration + 1) return;

    const atEnd = !!current.duration && current.position >= current.duration - 10;
    if (!atEnd) this._targetSeenMidway.add(url);
    if (this._pendingTargetSeek?.url === url) return;

    const now = Date.now();
    if (this._lastTargetSave !== undefined && now - this._lastTargetSave <= PROGRESS_SAVE_INTERVAL_MS) return;
    this._lastTargetSave = now;

    const entityId = this._renderedAudioUrls.get(url);
    const progress = this._storageHelper.getAudioProgress(url, entityId) || { currentTime: 0, completed: false };
    if (progress.completed) return;

    if (atEnd && this._targetSeenMidway.has(url)) {
      this._storageHelper.setAudioProgress(
        url,
        {
          ...progress,
          currentTime: 0,
          completed: true,
          completedAt: new Date().toISOString(),
          duration: current.duration,
        },
        entityId,
      );
      // For the "listened" icon, which sits outside the audio controls.
      this.requestUpdate();
    } else if (!atEnd && current.position > 0) {
      this._storageHelper.setAudioProgress(
        url,
        { ...progress, currentTime: current.position, duration: current.duration || progress.duration },
        entityId,
      );
    }
  }

  /**
   * Renders the audio controls into their containers. They are kept out of the card's own
   * template so that playback can move the seek bar without rebuilding every entry.
   * @param onlyUrl Limits the update to one episode.
   */
  private _renderAudio(onlyUrl?: string): void {
    this.shadowRoot
      ?.querySelectorAll<HTMLElement & { item: FeedEntry }>('.audio-player-container')
      .forEach((container) => {
        const url = container.item.audio as string;
        if (!onlyUrl || url === onlyUrl) render(this._renderAudioControls(container.item, url), container);
      });
  }

  private _renderAudioControls(item: FeedEntry, url: string): TemplateResult {
    const t = (key: string, args?: Record<string, string>): string =>
      localize(this.hass, `component.rss-accordion.card.${key}`, args);
    const playback = this._playbackFor(url, item.source_entity_id);
    const position = this._scrub?.url === url ? this._scrub.value : playback.position;
    const target = this._config.audio_target;
    const targetName = target ? this._getEntityName(target) : target;

    return html`
      <div class="audio-player ${playback.active ? 'active' : ''}">
        <button
          class="audio-button audio-play"
          ?disabled=${!playback.available}
          aria-label=${playback.playing ? t('pause') : t('play')}
          title=${playback.playing ? t('pause') : t('play')}
          @click=${() => this._togglePlay(item, url)}
        >
          <ha-icon icon=${playback.playing ? 'mdi:pause' : 'mdi:play'}></ha-icon>
        </button>
        <button
          class="audio-button audio-rewind"
          ?disabled=${!playback.canSeek}
          aria-label=${t('rewind')}
          title=${t('rewind')}
          @click=${() => this._skipEpisode(url, -15)}
        >
          <ha-icon icon="mdi:rewind-15"></ha-icon>
        </button>
        <div class="audio-track">
          <input
            class="audio-seek"
            type="range"
            min="0"
            max=${Math.floor(playback.duration) || 0}
            step="1"
            .value=${String(Math.floor(position))}
            ?disabled=${!playback.canSeek || !playback.duration}
            aria-label=${t('seek')}
            @input=${(e: Event) => this._onSeekInput(e, url)}
            @change=${(e: Event) => this._onSeekChange(e, url)}
          />
          <div class="audio-time">
            <span class="audio-position">${formatDuration(position)}</span>
            <span class="audio-duration">${playback.duration ? formatDuration(playback.duration) : '--:--'}</span>
          </div>
        </div>
        <button
          class="audio-button audio-forward"
          ?disabled=${!playback.canSeek}
          aria-label=${t('forward')}
          title=${t('forward')}
          @click=${() => this._skipEpisode(url, 30)}
        >
          <ha-icon icon="mdi:fast-forward-30"></ha-icon>
        </button>
      </div>
      ${
        target
          ? html`<div class="audio-target ${playback.available ? '' : 'unavailable'}">
              <ha-icon icon=${playback.available ? 'mdi:speaker' : 'mdi:speaker-off'}></ha-icon>
              <span> ${playback.available ? targetName : t('audio_target_unavailable', { entity: target })} </span>
            </div>`
          : ''
      }
    `;
  }

  private _toggleBookmark(e: Event, item: FeedEntry): void {
    e.stopPropagation();
    e.preventDefault();

    const isBookmarked = this._storageHelper.isBookmarked(item);
    if (!this._storageHelper.setBookmark(item, !isBookmarked)) {
      fireEvent(this, 'hass-notification', {
        message: localize(this.hass, 'component.rss-accordion.card.bookmark_failed'),
      });
    }
    this.requestUpdate();
  }

  private _getAllDisplayableItems(): FeedEntry[] {
    const itemsMap = new Map<string, FeedEntry>();

    // Add stored bookmarks first
    if (this._config.show_bookmarks) {
      const storedBookmarks = this._storageHelper.getBookmarkedItems();
      for (const item of storedBookmarks) {
        itemsMap.set(this._storageHelper.getBookmarkKey(item), item);
      }
    }

    // Add live feed items, overwriting stored ones if they conflict,
    // ensuring we have the latest version.
    const liveFeedItems = this._getFeedItems();
    for (const item of liveFeedItems) {
      itemsMap.set(this._storageHelper.getBookmarkKey(item), item);
    }

    const allItems = Array.from(itemsMap.values());

    // Sort all items by date, newest first
    allItems.sort(compareItemsNewestFirst);

    return allItems;
  }

  private _getFeedItems(): FeedEntry[] {
    const allItems: FeedEntry[] = [];

    for (const entityId of this._entities) {
      const stateObj = this.hass.states[entityId];
      if (!stateObj) {
        continue;
      }

      const feed = feedEntries(stateObj);
      if (feed) {
        // Ensure entries are sorted newest first BEFORE slicing!
        let entries = [...feed].sort(compareItemsNewestFirst);

        if (this._config.max_items_per_entity) {
          entries = entries.slice(0, this._config.max_items_per_entity);
        }
        // Tag each entry with its source entity
        const taggedEntries = entries.map((entry) => ({ ...entry, source_entity_id: entityId }));
        allItems.push(...taggedEntries);
      }
      // Handle event entities which represent a single item
      else if (entityId.startsWith('event.')) {
        const { title, link, summary, description, image } = stateObj.attributes;
        if (typeof title === 'string' && typeof link === 'string') {
          allItems.push({
            title,
            link,
            summary: (summary as string) ?? undefined,
            description: (description as string) ?? undefined,
            image: (image as string) ?? undefined,
            ...(this._config.description_attribute
              ? { [this._config.description_attribute]: stateObj.attributes[this._config.description_attribute] }
              : {}),
            published: stateObj.state,
            source_entity_id: entityId,
          });
        }
      }
    }

    return allItems;
  }

  /**
   * An entity's display name. `hass.formatEntityName` follows the device and
   * entity names the user set in the registry, which `friendly_name` only
   * approximates; a hass object without it (a test double, or a frontend from
   * before 2026.4) falls back to the friendly name, and an entity Home
   * Assistant does not know to its id.
   */
  private _getEntityName(entityId: string): string {
    const stateObj = this.hass.states[entityId];
    if (!stateObj) return entityId;
    return this.hass.formatEntityName?.(stateObj, ENTITY_NAME) || stateObj.attributes.friendly_name || entityId;
  }

  private _getItemSourceName(item: FeedEntry): string {
    const entityName = item.source_entity_id ? this._getEntityName(item.source_entity_id) : '';
    let itemSource = '';

    if (item.source && typeof item.source === 'string') {
      itemSource = item.source;
    } else if (item.category) {
      if (typeof item.category === 'string') itemSource = item.category;
      if (Array.isArray(item.category)) itemSource = item.category.join(', ');
    }

    if (this._entities.length > 1) {
      return itemSource ? `${entityName} (${itemSource})` : entityName;
    } else {
      return itemSource ? itemSource : entityName;
    }
  }

  private _shouldRenderChannelInfo(channel: Record<string, unknown> | undefined): boolean {
    if (!this._config.show_channel_info || !channel) {
      return false;
    }

    return !!(
      channel.title ||
      (this._config.show_channel_description !== false && (channel.description || channel.subtitle)) ||
      channel.image ||
      channel.link ||
      (this._config.show_published_date && (channel.published || channel.updated))
    );
  }

  private _renderChannelActions(channelLink: string | undefined, hasAnyBookmarks: boolean): TemplateResult {
    return html`
      <div class="channel-actions">
        ${
          channelLink && isSafeUrl(channelLink)
            ? html`<a class="channel-link" href="${channelLink}" target="_blank" rel="noopener noreferrer"
                >${localize(this.hass, 'component.rss-accordion.card.visit_channel')}</a
              >`
            : ''
        }
        ${this._renderBookmarkFilter(hasAnyBookmarks)}
      </div>
    `;
  }

  private _renderChannelInfo(channel: Record<string, unknown> | undefined, hasAnyBookmarks: boolean): TemplateResult {
    if (!channel) {
      return html``;
    }

    const channelTitle = channel.title as string | undefined;
    const channelLink = channel.link as string | undefined;
    const rawChannelDescription = (channel.description || channel.subtitle) as string | undefined;
    // Feeds often put HTML here. It is shown as text, so the tags come off before truncating;
    // script and style bodies are code, not words, and go with their tags.
    let channelDescription: string | undefined;
    if (rawChannelDescription) {
      const doc = new DOMParser().parseFromString(rawChannelDescription, 'text/html');
      doc.querySelectorAll('script, style, noscript').forEach((el) => el.remove());
      channelDescription = doc.body.textContent?.replace(/\s+/g, ' ').trim();
    }
    const rawChannelImage = channel.image as string | undefined;
    const channelImage = isSafeUrl(rawChannelImage, true) ? rawChannelImage : undefined;
    // Cropping a picture that is not being shown reserves a hole where it would
    // have been, so the crop comes off with the picture.
    const channelImageFailed = channelImage !== undefined && this._failedChannelImage === channelImage;
    const channelPublished = itemDate(channel);
    const formattedChannelPublished = channelPublished ? formatDate(channelPublished, this.hass) : undefined;

    return html`
      <div class="channel-info ${this._config.crop_channel_image && !channelImageFailed ? 'cropped-image' : ''}">
        ${
          channelImage
            ? html`<img
                class="channel-image"
                src="${channelImage}"
                alt="${channelTitle || localize(this.hass, 'component.rss-accordion.card.channel_image_alt')}"
                @error=${this._onChannelImageError}
                @load=${this._onChannelImageLoad}
              />`
            : ''
        }
        <div class="channel-text">
          ${channelTitle ? html`<h2 class="channel-title">${channelTitle}</h2>` : ''}
          ${
            this._config.show_published_date && formattedChannelPublished
              ? html`<p class="channel-published">
                  <span class="label">${localize(this.hass, 'component.rss-accordion.card.last_updated')}:</span>
                  ${formattedChannelPublished}
                </p>`
              : ''
          }
          ${
            this._config.show_channel_description !== false && channelDescription
              ? html`<div
                  class="channel-description-container ${this._isDescriptionExpanded ? 'expanded' : ''}"
                  style="${this._isDescriptionExpanded ? `max-height: 1000px` : ''}"
                >
                  <p class="channel-description">
                    ${
                      this._isDescriptionExpanded
                        ? channelDescription
                        : truncate(channelDescription, this._config.max_channel_description_length ?? 180)
                    }
                  </p>
                  ${
                    channelDescription.length > (this._config.max_channel_description_length ?? 180)
                      ? html`<button class="toggle-description" @click=${this._toggleDescription}>
                          ${localize(
                            this.hass,
                            this._isDescriptionExpanded
                              ? 'component.rss-accordion.card.show_less'
                              : 'component.rss-accordion.card.show_more',
                          )}
                        </button>`
                      : ''
                  }
                </div>`
              : ''
          }
          ${this._renderChannelActions(channelLink, hasAnyBookmarks)}
        </div>
      </div>
    `;
  }

  /**
   * Hides an image that failed to load.
   *
   * A broken `<img>` paints its alt text - wrapped over several lines next to
   * the title - or a broken-file icon, which is worse than no image at all.
   *
   * The class is only ever a reaction to what this element did, and the
   * `class` attribute it goes on is a static part of the template that lit
   * writes once and never revisits, so mutating it here is safe. It has to come
   * off again, though: nodes are keyed and outlive their contents, so an `<img>`
   * whose `src` later rebinds to a working URL would otherwise stay hidden for
   * the life of the card.
   */
  private _onImageError(e: Event): void {
    (e.target as HTMLImageElement).classList.add('image-failed');
  }

  private _onImageLoad(e: Event): void {
    (e.target as HTMLImageElement).classList.remove('image-failed');
  }

  /**
   * The same for the channel image, which additionally drives the crop.
   *
   * The crop lives on `.channel-info`, whose `class` attribute lit owns through
   * a binding. Reaching in and removing `cropped-image` by hand only appeared
   * to work: lit skips writing an attribute whose value has not changed, so the
   * removal survived until the binding produced a different string - toggling
   * the crop off and on in the editor put the crop back while the picture
   * stayed hidden. It is derived from state and rendered now, so lit remains
   * the only writer.
   */
  private _onChannelImageError(e: Event): void {
    const img = e.target as HTMLImageElement;
    img.classList.add('image-failed');
    this._failedChannelImage = img.getAttribute('src') ?? undefined;
  }

  private _onChannelImageLoad(e: Event): void {
    (e.target as HTMLImageElement).classList.remove('image-failed');
    this._failedChannelImage = undefined;
  }

  private _toggleDescription(): void {
    this._isDescriptionExpanded = !this._isDescriptionExpanded;
  }

  /**
   * Turns an entry attribute into HTML text. feedparser exposes `content` as a list of
   * `{value, type, ...}` objects (Atom can carry several), so the `value` fields are joined.
   * @param raw The raw attribute value.
   * @returns The text, or an empty string when the attribute holds none.
   */
  private _attributeText(raw: unknown): string {
    if (typeof raw === 'string') return raw;
    const parts = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
    return parts
      .map((part) => (typeof part === 'string' ? part : (part as { value?: unknown } | null)?.value))
      .filter((value): value is string => typeof value === 'string' && hasReadableText(value))
      .join('\n');
  }

  /**
   * Picks the item's body: the configured `description_attribute`, else a summary
   * with readable text, else `description`.
   * @param item The feed entry.
   * @returns The HTML to render, unsanitized.
   */
  private _getItemContent(item: FeedEntry): string {
    const attribute = this._config.description_attribute;
    const custom = attribute ? this._attributeText(item[attribute]) : '';
    if (hasReadableText(custom)) return custom;
    if (hasReadableText(item.summary)) return item.summary as string;
    return item.description || item.summary || '';
  }

  private _renderItem(item: FeedEntry): TemplateResult {
    const showImage = this._config.show_item_image !== false && isSafeUrl(item.image, true);
    // With a hero image from `item.image`, the summary's own images would show it twice.
    const summary = sanitizeHtml(this._getItemContent(item), showImage);

    const publishedDate = itemDate(item);
    const formattedDate = publishedDate ? formatDate(publishedDate, this.hass) : '';

    const newPillDurationHours = this._config.new_pill_duration_hours ?? 1;
    const ageInMinutes = publishedDate ? (Date.now() - publishedDate.getTime()) / (1000 * 60) : NaN;
    const isNew = ageInMinutes >= 0 && ageInMinutes < newPillDurationHours * 60;
    const isBookmarked = this._storageHelper.isBookmarked(item);

    const audioUrlString = item.audio as string | undefined;
    if (audioUrlString && this._config.show_audio_player !== false) {
      this._renderedAudioUrls.set(audioUrlString, item.source_entity_id);
    }
    const audioProgress = audioUrlString
      ? this._storageHelper.getAudioProgress(audioUrlString, item.source_entity_id)
      : null;
    const isCompleted = audioProgress?.completed ?? false;

    let listenedTooltip = localize(this.hass, 'component.rss-accordion.card.listened');
    if (isCompleted && audioProgress?.completedAt) {
      const completedDate = formatDate(audioProgress.completedAt, this.hass);
      // formatDate answers an unparsable timestamp with an empty string, and
      // "Listened on: " with nothing behind it says less than "Listened".
      // Stored progress can carry one: it is whatever was in localStorage when
      // the episode finished, from any version of this card.
      if (completedDate) {
        listenedTooltip = localize(this.hass, 'component.rss-accordion.card.listened_on', { date: completedDate });
      }
    }

    const imageStyles = {
      aspectRatio: this._config.image_ratio,
      objectFit: this._config.image_fit_mode || 'cover',
    };

    // An entry without a title would otherwise render an empty, clickable row.
    const title = item.title?.trim() || localize(this.hass, 'component.rss-accordion.card.untitled');

    return html`
      <details class="accordion-item" data-key=${this._storageHelper.getBookmarkKey(item)}>
        <summary class="accordion-header" @click=${this._onSummaryClick}>
          <div class="header-main">
            ${
              isSafeUrl(item.link)
                ? html`<a class="title-link" href="${item.link}" target="_blank" rel="noopener noreferrer">
                    ${title}
                  </a>`
                : html`<span class="title-link">${title}</span>`
            }
            <div class="header-badges">
              ${
                this._config.show_bookmarks
                  ? html`<button
                      type="button"
                      class="bookmark-button"
                      aria-pressed=${isBookmarked ? 'true' : 'false'}
                      aria-label=${localize(this.hass, 'component.rss-accordion.card.add_bookmark')}
                      title="${localize(
                        this.hass,
                        isBookmarked
                          ? 'component.rss-accordion.card.remove_bookmark'
                          : 'component.rss-accordion.card.add_bookmark',
                      )}"
                      @click=${(e: Event) => this._toggleBookmark(e, item)}
                    >
                      <ha-icon icon=${isBookmarked ? 'mdi:star' : 'mdi:star-outline'}></ha-icon>
                    </button>`
                  : ''
              }
              ${
                isNew
                  ? html`<span class="new-pill">${localize(this.hass, 'component.rss-accordion.card.new_pill')}</span>`
                  : ''
              }
              ${
                audioUrlString && isCompleted
                  ? html`<ha-icon
                      class="listened-icon"
                      icon="mdi:check-circle-outline"
                      title="${listenedTooltip}"
                    ></ha-icon>`
                  : ''
              }
            </div>
          </div>
        </summary>
        <div class="accordion-content">
          ${
            (this._config.show_source !== undefined ? this._config.show_source : this._entities.length > 1) &&
            (item.source_entity_id || item.category || item.source)
              ? html`<div class="item-source">
                  ${localize(this.hass, 'component.rss-accordion.card.source')}: ${this._getItemSourceName(item)}
                </div>`
              : ''
          }
          ${
            /* No parsable date at all: an empty row beats "Invalid Date". */
            formattedDate ? html`<div class="item-published">${formattedDate}</div>` : ''
          }
          ${
            showImage
              ? html`<img
                  class="item-image"
                  src="${item.image as string}"
                  alt="${title}"
                  style=${styleMap(imageStyles)}
                  @error=${this._onImageError}
                  @load=${this._onImageLoad}
                />`
              : ''
          }
          ${
            this._config.show_audio_player !== false && item.audio
              ? html`<div class="audio-player-container" .item=${item}></div>`
              : ''
          }
          ${
            hasReadableText(summary) || /<img/i.test(summary)
              ? html`<div class="item-summary" .innerHTML=${summary}></div>`
              : ''
          }
          ${
            isSafeUrl(item.link)
              ? html`<a class="item-link" href="${item.link}" target="_blank" rel="noopener noreferrer">
                  ${localize(this.hass, 'component.rss-accordion.card.to_news_article')}
                </a>`
              : ''
          }
        </div>
      </details>
    `;
  }

  protected render(): TemplateResult {
    this._renderedAudioUrls.clear();
    if (!this._config || !this.hass) {
      return html``;
    }

    // If no entities are configured or found
    if (this._entities.length === 0) {
      return html`
        <ha-card .header=${this._config.title}>
          <div class="card-content warning">
            ${localize(this.hass, 'component.rss-accordion.card.entity_not_found', { entity: 'No entity configured' })}
          </div>
        </ha-card>
      `;
    }

    // Check if at least one entity exists
    const someEntityExists = this._entities.some((id) => this.hass.states[id]);
    if (!someEntityExists) {
      return html`
        <ha-card .header=${this._config.title}>
          <div class="card-content warning">
            ${localize(this.hass, 'component.rss-accordion.card.entity_not_found', {
              entity: this._entities.join(', '),
            })}
          </div>
        </ha-card>
      `;
    }

    // Use the first entity for channel info, if available
    const firstStateObj = this.hass.states[this._entities[0]];
    const channel = firstStateObj?.attributes.channel as Record<string, unknown> | undefined;
    let allEntries = this._getAllDisplayableItems();
    const hasAnyBookmarks = !!(
      this._config.show_bookmarks && allEntries.some((item) => this._storageHelper.isBookmarked(item))
    );

    const shouldRenderChannel = this._shouldRenderChannelInfo(channel);

    if (this._config.show_bookmarks && this._showOnlyBookmarks) {
      allEntries = allEntries.filter((item) => this._storageHelper.isBookmarked(item));
    }

    const maxItems = this._config.max_items ?? allEntries.length;
    const itemsToDisplay = allEntries.slice(0, maxItems);

    if (itemsToDisplay.length === 0) {
      if (this._showOnlyBookmarks) {
        return html`
          <ha-card .header=${this._config.title}>
            <div class="card-content">
              ${
                shouldRenderChannel
                  ? this._renderChannelInfo(channel, hasAnyBookmarks)
                  : this._renderChannelActions(undefined, hasAnyBookmarks) /* Render filter button */
              }
              <i>${localize(this.hass, 'component.rss-accordion.card.no_bookmarked_entries')}</i>
            </div>
          </ha-card>
        `;
      }
      return html`<ha-card .header=${this._config.title}>${this._renderEmptyState()}</ha-card>`;
    }

    return html`
      <ha-card .header=${this._config.title}>
        <div class="card-content">
          ${
            shouldRenderChannel
              ? this._renderChannelInfo(channel, hasAnyBookmarks)
              : this._renderChannelActions(undefined, hasAnyBookmarks) /* Render filter button */
          }
          ${
            /* Keyed, so an entry keeps its own DOM node - and with it its open
               panel, height and audio position - when the feed reorders. */
            repeat(
              itemsToDisplay,
              (item) => this._storageHelper.getBookmarkKey(item),
              (item) => this._renderItem(item),
            )
          }
        </div>
      </ha-card>
    `;
  }

  /**
   * Explains why there is nothing to show.
   *
   * An entity that is down and an entity that was never a feed both used to read
   * as "No entries available in feed", which sends the user looking at the feed
   * instead of at their configuration.
   */
  private _renderEmptyState(): TemplateResult {
    const known = this._entities.filter((entityId) => this.hass.states[entityId]);

    const unavailable = known.filter((entityId) =>
      ['unavailable', 'unknown'].includes(this.hass.states[entityId].state),
    );
    if (unavailable.length === known.length) {
      return html`<div class="card-content warning">
        ${localize(this.hass, 'component.rss-accordion.card.entity_unavailable', { entity: unavailable.join(', ') })}
      </div>`;
    }

    const withoutFeed = known.filter((entityId) => !hasFeedAttribute(this.hass.states, entityId));
    if (withoutFeed.length === known.length) {
      return html`<div class="card-content warning">
        ${localize(this.hass, 'component.rss-accordion.card.entity_no_feed', { entity: withoutFeed.join(', ') })}
      </div>`;
    }

    return html`<div class="card-content">
      <i>${localize(this.hass, 'component.rss-accordion.card.no_entries')}</i>
    </div>`;
  }

  /**
   * The `size` token this core's `ha-button` understands.
   *
   * The vocabulary was renamed in 2026.7: up to and including 2026.6 the
   * component documents `small`/`medium`/`large` and styles `:host([size="small"])`,
   * from 2026.7 it documents `xs`/`s`/`m`/`l`/`xl` and styles `:host([size="s"])`.
   * Neither version aliases the other's tokens and neither says anything about
   * one it does not know - an unrecognised `size` is silently dropped and the
   * button renders at its default size.
   *
   * That rename lands three releases above the minimum this card supports, so
   * one hard-coded token is wrong on one side of it or the other. An
   * unreadable version resolves to the current vocabulary, which is the one
   * every core from here on will speak.
   */
  private _buttonSize(): 'small' | 's' {
    const version = this.hass?.config?.version;
    const match = /^(\d+)\.(\d+)/.exec(version ?? '');
    if (!match) return 's';

    const [year, month] = [Number(match[1]), Number(match[2])];
    return year > 2026 || (year === 2026 && month >= 7) ? 's' : 'small';
  }

  private _renderBookmarkFilter(hasAnyBookmarks: boolean): TemplateResult {
    if (!this._config.show_bookmarks) {
      return html``;
    }

    return html`
      <ha-button
        appearance=${this._showOnlyBookmarks ? 'accent' : 'outlined'}
        class="bookmark-filter-button ${this._showOnlyBookmarks ? 'active' : ''}"
        ?disabled=${!hasAnyBookmarks}
        size=${this._buttonSize()}
        title="${
          !hasAnyBookmarks
            ? localize(this.hass, 'component.rss-accordion.card.no_bookmarks_yet_tooltip')
            : localize(this.hass, 'component.rss-accordion.card.show_bookmarked')
        }"
        @click=${() => {
          if (hasAnyBookmarks) {
            this._showOnlyBookmarks = !this._showOnlyBookmarks;
          }
        }}
      >
        <ha-icon icon="mdi:star"></ha-icon>
        <span class="button-text">${localize(this.hass, 'component.rss-accordion.card.show_bookmarked')}</span>
      </ha-button>
    `;
  }

  static styles = [
    css`
      ${unsafeCSS(styles)}
    `,
  ];
}

// A duplicate Lovelace resource entry loads this bundle twice. An unguarded define throws and
// takes the second copy down with it, so register only if nobody registered us before.
if (!customElements.get(ELEMENT_NAME)) {
  customElements.define(ELEMENT_NAME, RssAccordion);
}

if (typeof window !== 'undefined') {
  window.customCards = window.customCards || [];
  // Same duplicate load: a second push would list the card twice in the card picker.
  if (!window.customCards.some((card) => card.type === ELEMENT_NAME)) {
    window.customCards.push({
      type: ELEMENT_NAME,
      name: 'RSS Accordion',
      description: 'A card to display RSS feed items in an accordion style.',
      documentationURL: 'https://github.com/timmaurice/lovelace-rss-accordion',
      preview: true,
      // HA 2026.6+ asks this for every entity the "Add card" search turns up; older cores ignore it.
      getEntitySuggestion: (hass: HomeAssistant, entityId: string) => {
        if (!isSuggestedFeed(hass, entityId)) return null;
        // `custom:` is only added to the entries HA builds from customCards itself;
        // a config handed back from here is taken literally.
        return { config: { type: `custom:${ELEMENT_NAME}`, entity: entityId, ...DEFAULT_CARD_OPTIONS } };
      },
    });
  }
}
