# RSS Accordion Card

[![Marketplace / HACS](https://img.shields.io/badge/Marketplace%20%2F%20HACS-Default-41BDF5.svg?style=flat-square)](https://hacs.xyz/docs/marketplace/)
![GitHub release (latest by date)](https://img.shields.io/github/v/release/timmaurice/lovelace-rss-accordion?style=flat-square)
[![GH-downloads](https://img.shields.io/github/downloads/timmaurice/lovelace-rss-accordion/total?style=flat-square)](https://github.com/timmaurice/lovelace-rss-accordion/releases)
[![GH-last-commit](https://img.shields.io/github/last-commit/timmaurice/lovelace-rss-accordion.svg?style=flat-square)](https://github.com/timmaurice/lovelace-rss-accordion/commits/master)
[![GH-code-size](https://img.shields.io/github/languages/code-size/timmaurice/lovelace-rss-accordion.svg?style=flat-square)](https://github.com/timmaurice/lovelace-rss-accordion)
![GitHub](https://img.shields.io/github/license/timmaurice/lovelace-rss-accordion?style=flat-square)

A custom Lovelace card for Home Assistant to display RSS feed items from a sensor ([A better feedparser](https://github.com/timmaurice/feedparser)), ([feedparser](https://github.com/custom-components/feedparser)) or event entity ([feedreader](https://www.home-assistant.io/integrations/feedreader/)) in an accordion style.

## Features

### Core Functionality & Layout

- **Flexible Data Source**: Displays items from a `sensor` entity (e.g., Feed Parser) or an `event` entity (e.g., core `feedreader`). Supports both RSS feeds (using the `published` field) and Atom feeds (using the `updated` field). An `event` entity shows a single item, see [Sensor or event entity?](#sensor-or-event-entity).
- **Multiple Feed Aggregation**: Combine items from multiple RSS entities into a single card, automatically sorted by publication date.
- **Accordion Layout**: Each feed item is presented in a clean, collapsible accordion view, with an option to allow single or multiple items to be open at once.
- **Customizable Display**: Control the maximum number of items shown and optionally open the latest item or all items automatically on card load.
- **Channel Information**: Optionally display the feed's channel details, such as title, description, and image.

### Visuals & User Experience

- **Recent Item Indicator**: A "NEW" pill highlights recent articles, with a configurable duration.
- **Read/Unread Tracking**: Visited article links are greyed out, making it easy to see what you've already read.
- **Hero Images**: Automatically displays a hero image if provided in the feed, and hides duplicate images from the summary to keep the layout clean.
- **Persistent Bookmarking**: Star your favorite items to save them permanently in your browser. Bookmarked items will remain visible even after they disappear from the live RSS feed. Bookmarks and listening progress belong to the feed, so they stay when you add or remove other feeds, and cards that show the same feed share them.

### Podcast & Audio Features

- **Built-in Audio Player**: Includes an integrated player for feeds with audio enclosures, perfect for podcasts.
- **Keeps Playing**: Audio continues when you switch views or dashboards, with lock-screen and media-key controls. Only one episode plays at a time.
- **Play on a Speaker**: Set `audio_target` to send episodes to a `media_player` entity instead of the browser.
- **Playback Persistence**: Remembers your listening progress. Audio resumes where you left off after a refresh, and a "Listened" icon with a completion timestamp appears for finished tracks.

| Home Assistant Blog                                                                                                                                                       | The Daily Audio Podcast RSS                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <img src="https://raw.githubusercontent.com/timmaurice/lovelace-rss-accordion/main/screenshot.png" alt="RSS Accordion Card - Home Assistant Blog Screenshot" width="460"> | ![RSS Accordion Card - The Daily Audio Podcast Screenshot](https://raw.githubusercontent.com/timmaurice/lovelace-rss-accordion/main/screenshot-audio.png) |

## Localization

The card and its editor are available in the following languages:

- Basque
- English
- French
- German
- Spanish

<details>
<summary>Contributing Translations</summary>

If you would like to contribute a new translation:

1.  Fork the repository on GitHub.
2.  Copy the `src/translation/en.json` file and rename it to your language code (e.g., `it.json` for Italian).
3.  Translate all the values in the new file.
4.  Register the language in `src/localize.ts`.
5.  Submit a pull request with your changes.

</details>

## Requirements

Home Assistant **2026.5** or newer, declared in `hacs.json`. On an older core HACS shows
the update but refuses to install it, and the installed version keeps working.

The minimum is the visual editor's, not the card's. The editor labels its switches
through `ha-switch`'s default slot, which Home Assistant renders since 2026.5, and builds
its fields on `ha-input`, introduced in 2026.4; on an older core the switches lose their
labels and the fields render as empty unknown elements. The card itself uses nothing newer
and renders correctly on older cores, so a YAML-configured dashboard is unaffected - but
the minimum applies to installation, so those cores cannot install this version.

The bookmark filter button adapts to the core it runs on: `ha-button` renamed its size
tokens from `small`/`medium`/`large` to `xs`/`s`/`m`/`l`/`xl` in 2026.7, and neither
version understands the other's, so the card picks the one the running core knows.

<!-- ha-marketplace:exclude-start -->

## Installation

### Marketplace or HACS (Recommended)

This card is in the default catalog. From Home Assistant 2026.11, find it under **Settings** → **Marketplace**; on earlier versions, in the [Home Assistant Community Store (HACS)](https://hacs.xyz/). The button opens it in whichever of the two your Home Assistant has:

<a href="https://my.home-assistant.io/redirect/hacs_repository/?owner=timmaurice&repository=lovelace-rss-accordion&category=plugin" target="_blank" rel="noreferrer noopener"><img src="https://my.home-assistant.io/badges/hacs_repository.svg" alt="Open this repository in the Marketplace or HACS of your Home Assistant instance." /></a>

<details>
<summary>Manual Installation</summary>

1.  Download the `rss-accordion.js` file from the latest release.
2.  Place it in your `config/www` directory.
3.  Add the resource reference to your Lovelace configuration under `Settings` -> `Dashboards` -> `...` -> `Resources`.
    - URL: `/local/rss-accordion.js`
    - Resource Type: `JavaScript Module`

You can now add the card to your dashboard.

</details>

<!-- ha-marketplace:exclude-end -->

## Configuration

| Name                             | Type    | Default        | Description                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | ------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`                           | string  | **Required**   | `custom:rss-accordion`                                                                                                                                                                                                                                                                                                       |
| `entity`                         | string  | **Required\*** | The entity ID of your feed sensor or event. \*Either `entity` or `entities` is required.                                                                                                                                                                                                                                     |
| `entities`                       | list    | _optional_     | A list of entity IDs to aggregate items from multiple feeds. Items are sorted by publication date. \*Either `entity` or `entities` is required.                                                                                                                                                                              |
| `title`                          | string  | `''`           | The title of the card.                                                                                                                                                                                                                                                                                                       |
| `description_attribute`          | string  | _optional_     | An entry attribute to show as the item text instead of `summary`/`description`, for feeds that keep their text in a field of their own (e.g. `gera_description` on RP Online). A list of `{value, ...}` objects, as feedparser gives for `content`, is joined into the full text. Items without it fall back to the summary. |
| `max_items`                      | number  | All items      | The maximum number of feed items to display.                                                                                                                                                                                                                                                                                 |
| `max_items_per_entity`           | number  | All items      | The maximum number of feed items to extract from each configured entity. Useful for ensuring slower feeds are not entirely overwhelmed by high-volume feeds before the global `max_items` limit.                                                                                                                             |
| `new_pill_duration_hours`        | number  | `1`            | The duration in hours for which the "NEW" pill is shown on recent items.                                                                                                                                                                                                                                                     |
| `refresh_interval`               | number  | _optional_     | The interval in minutes at which the card refreshes its feeds with the `homeassistant.update_entity` action while it is visible in an open browser tab. It skips a turn if another screen or the integration has refreshed the feed since the last one, so a feed can get up to two intervals old.                           |
| `show_item_image`                | boolean | `true`         | If `false`, hides the main image for each feed item.                                                                                                                                                                                                                                                                         |
| `image_ratio`                    | string  | `auto`         | The CSS `aspect-ratio` for item images (e.g., `16/9`, `1.77`). Images are cropped to fit.                                                                                                                                                                                                                                    |
| `image_fit_mode`                 | string  | `cover`        | How the image should fit. `cover` (fill & crop) or `contain` (fit inside).                                                                                                                                                                                                                                                   |
| `open_behavior`                  | string  | `none`         | Determines which items are open by default when the card loads. Options: `none` (keep all closed), `latest` (open the newest item), or `all` (open all items).                                                                                                                                                               |
| `allow_multiple`                 | boolean | `false`        | If `true`, allows multiple accordion items to be open simultaneously.                                                                                                                                                                                                                                                        |
| `show_source`                    | boolean | Dynamic        | If `true`/`false`, explicitly toggles the visibility of the feed's source next to each item. When displayed, it dynamically extracts the item's internal `category` or `source` metadata before falling back to the parent entity's name. By default, it is only shown when using multiple `entities`.                       |
| `show_audio_player`              | boolean | `true`         | If `false`, hides the audio player for feed items that include an audio enclosure (e.g., podcasts).                                                                                                                                                                                                                          |
| `audio_target`                   | string  | _optional_     | A `media_player` entity to play episodes on (e.g. a Cast or Sonos speaker) instead of in the browser. Seeking is offered only if the player supports it.                                                                                                                                                                     |
| `show_bookmarks`                 | boolean | `false`        | If `true`, enables a bookmarking feature, allowing you to star items and filter for them.                                                                                                                                                                                                                                    |
| `show_channel_info`              | boolean | `false`        | If `true`, displays the channel's info (title, description, image) above the feed items. This option is only available for entities that have a `channel` attribute (e.g. from the `feedparser` custom integration).                                                                                                         |
| `show_channel_description`       | boolean | `true`         | If `false`, hides the channel description. Only applicable if `show_channel_info` is true and a description exists.                                                                                                                                                                                                          |
| `max_channel_description_length` | number  | `180`          | The maximum number of characters to display for the channel description. Truncated descriptions will end with an ellipsis. Only applicable if `show_channel_description` is true.                                                                                                                                            |
| `crop_channel_image`             | boolean | `false`        | If `true`, displays the channel image as a 60x60px cropped circle. By default, the image is shown at 50% width without cropping. Only applicable if `show_channel_info` is true and a channel image exists.                                                                                                                  |
| `show_published_date`            | boolean | `false`        | If `true`, displays the channel's last update time. Only applicable if `show_channel_info` is true and the sensor has a `channel.published` or `channel.updated` attribute (the `_iso` variants are preferred when present).                                                                                                 |

### Sensor or event entity?

The core [feedreader](https://www.home-assistant.io/integrations/feedreader/) integration creates an `event` entity that only holds the **newest** feed entry. Its earlier entries are not kept in the entity or in its history, so the card shows exactly one item for it, whatever `max_items` says. The integration's own "maximum entries" setting does not change this.

For a list of entries, use a sensor from [A better Feedparser](https://github.com/timmaurice/feedparser), which keeps the entries in an attribute. Add it under **Settings > Devices & Services**, or in `configuration.yaml`:

```yaml
sensor:
  - platform: feedparser
    name: My News
    feed_url: https://example.com/feed.xml
    show_topn: 20
    scan_interval:
      minutes: 30
```

Then point the card at the sensor (`sensor.my_news`).

#### Dates

Feedparser formats an entry's `published`/`updated` date with its `date_format`, and the default format names no time zone. Recent versions also send `published_iso`/`updated_iso` (ISO 8601 with the UTC offset); the card reads those for the shown date and time, the sort order and the "NEW" pill, so they are correct in any browser time zone and with any `date_format`. With an older Feedparser, or another source, the card parses `published`/`updated` as before: give the sensor a `date_format` that includes the zone (e.g. `%a, %d %b %Y %H:%M:%S %Z`) or the times are read as the browser's local time.

### Examples

#### Single Feed

```yaml
type: custom:rss-accordion
title: Home Assistant Blog
entity: sensor.home_assistant_blog_feed
max_items: 5
new_pill_duration_hours: 24
refresh_interval: 30
image_ratio: 16/9
image_fit_mode: cover
```

#### Multiple Feeds (Aggregated)

```yaml
type: custom:rss-accordion
title: News Aggregator
entities:
  - sensor.tech_news
  - sensor.local_news
  - sensor.weather_alerts
max_items: 15
max_items_per_entity: 5
show_bookmarks: true
```

<!-- ha-marketplace:exclude-start -->

## Development

<details>
<summary>To contribute to the development, you'll need to set up a build environment.</summary>

1.  **Clone the repository:**

    ```bash
    git clone https://github.com/timmaurice/lovelace-rss-accordion.git
    cd lovelace-rss-accordion
    ```

2.  **Install dependencies:**

    ```bash
    npm install
    ```

3.  **Start the development server:**
    This command will build for changes in the `src` directory and rebuild the card.

    ```bash
    npm run build
    ```

4.  In your Home Assistant instance, you will need to configure Lovelace to use the local development version of the card from `dist/rss-accordion.js`.

5.  **Run the end-to-end tests** (Docker and the sibling [`feedparser`](https://github.com/timmaurice/feedparser) checkout at `../feedparser` are required):

    ```bash
    npx playwright install chromium
    npm run test:e2e
    ```

    This installs missing dependencies, builds the card, starts Home Assistant from `docker-compose.yml`, and on a fresh clone seeds `test/ha-config`, creates the test user and registers the card resource itself. The same suite runs in GitHub Actions on every pull request.

</details>

<!-- ha-marketplace:exclude-end -->

---

For further assistance or to [report issues](https://github.com/timmaurice/lovelace-rss-accordion/issues), please visit the [GitHub repository](https://github.com/timmaurice/lovelace-rss-accordion).

## ☕ Support My Work

[<img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" height="30" />](https://www.buymeacoffee.com/timmaurice)
