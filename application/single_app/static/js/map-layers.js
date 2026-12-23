// map-layers.js
// Imagery layers in the classic interface: reading them, their dates and legends, and one reader's choices.
//
// This is the classic copy of the V2 modules mapLayers.ts, mapLayerPreferences.ts and mapCompare.ts, because classic pages load
// their scripts without a build. test_v2_map_layers_logic.mjs and test_v2_map_compare_logic.mjs run the same checks on both, so change them together.
// Both follow the layer contract in map_layer_contract.py: a layer never holds an address, a layer that breaks the
// contract isn't drawn, and a tile is only ever asked for from SimpleChat's own route.
//
// The choices are kept under the same name in the browser as V2's, so a map looks the same in both interfaces.
//
// Nothing here touches the page, so it can be tested directly.

/** SimpleChat's one route for imagery tiles. */
export const MAP_LAYER_TILE_PATH = '/api/map-layers/tile';

/** A map with no background. */
export const NO_BASEMAP = 'none';

const BASEMAP_NAMES = {
    'microsoft.base.road': 'Road',
    'microsoft.imagery': 'Satellite',
    [NO_BASEMAP]: 'None',
};
const TILESET_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const MAX_ZOOM = 22;
const MAX_ORDER = 9999;
const MOSAIC_ITEMS = [2, 10];
const LEGEND_STOPS = [2, 16];
const LEGEND_CLASSES = [1, 64];
const LAYER_ID_PATTERN = /^L-[0-9]{4,7}$/;
const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RENDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_=-]{20,4096}$/;
const MOMENT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const DATE_FIELDS = ['acquired_at', 'acquired_from', 'acquired_to'];
const LAYER_FIELDS = [
    'kind', 'title', 'source', ...DATE_FIELDS, 'bounds', 'min_zoom', 'max_zoom',
    'opacity', 'visible', 'order', 'attribution', 'legend',
];

/** The layer breaks the contract. It stays inside this module: a reader answers null. */
class LayerRefused extends Error {}

function refuse() {
    throw new LayerRefused();
}

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value, required, optional = []) {
    if (!isRecord(value)
        || Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
        || required.some((key) => !(key in value))) {
        refuse();
    }
    return value;
}

function number(value, low = -Infinity, high = Infinity) {
    return typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? value : refuse();
}

function integer(value, low, high) {
    const read = number(value, low, high);
    return Number.isInteger(read) ? read : refuse();
}

function text(value, maximum, required = true) {
    const read = typeof value === 'string' ? value.split(/\s+/).filter(Boolean).join(' ') : refuse();
    return (required && !read) || [...read].length > maximum ? refuse() : read;
}

function matching(value, pattern) {
    return typeof value === 'string' && pattern.test(value) ? value : refuse();
}

function entries(value, [minimum, maximum]) {
    return Array.isArray(value) && value.length >= minimum && value.length <= maximum ? value : refuse();
}

function moment(value) {
    const [, year, month, day] = (typeof value === 'string' ? MOMENT_PATTERN.exec(value) : null) ?? refuse();
    // Date.parse turns 30 February into 2 March, so the day itself is checked.
    const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    const at = Date.parse(value);
    if (Number.isNaN(at) || calendar.getUTCMonth() !== Number(month) - 1 || calendar.getUTCDate() !== Number(day)) {
        refuse();
    }
    return `${new Date(at).toISOString().slice(0, 19)}Z`;
}

function readSource(raw) {
    const source = object(
        raw, ['type', 'action_id', 'action_scope', 'collection', 'render'], ['action_owner_id', 'item', 'items'],
);
    const { type, action_scope: scope } = source;
    if (type !== 'planetary_computer' && type !== 'geocatalog') refuse();
    if (scope !== 'global' && scope !== 'group' && scope !== 'personal') refuse();
    const owner = source.action_owner_id ?? null;
    const single = source.item ?? null;
    const several = source.items ?? null;
    if ((scope === 'global') !== (owner === null) || (single === null) === (several === null)) refuse();
    const items = (several === null ? [single] : entries(several, MOSAIC_ITEMS))
        .map((item) => matching(item, SOURCE_ID_PATTERN));
    if (new Set(items).size !== items.length) refuse();
    return {
        type,
        actionId: matching(source.action_id, SOURCE_ID_PATTERN),
        actionScope: scope,
        actionOwnerId: owner === null ? '' : matching(owner, SOURCE_ID_PATTERN),
        collection: matching(source.collection, SOURCE_ID_PATTERN),
        items,
        render: matching(source.render, RENDER_PATTERN),
    };
}

function readBounds(raw) {
    const [west, south, east, north] = entries(raw, [4, 4])
        .map((value, index) => number(value, index % 2 ? -90 : -180, index % 2 ? 90 : 180));
    return west < east && south < north ? [west, south, east, north] : refuse();
}

function readLegend(raw) {
    if (raw === null || raw === undefined) {
        return null;
    }
    if (isRecord(raw) && raw.type === 'ramp') {
        const legend = object(raw, ['type', 'min', 'max', 'stops'], ['unit']);
        const min = number(legend.min);
        const max = number(legend.max);
        const stops = entries(legend.stops, LEGEND_STOPS).map((entry) => {
            const stop = object(entry, ['value', 'color']);
            return { value: number(stop.value, min, max), color: matching(stop.color, COLOR_PATTERN).toLowerCase() };
        });
        if (min >= max || stops.some((stop, index) => index > 0 && stops[index - 1].value >= stop.value)) refuse();
        return { type: 'ramp', min, max, unit: text(legend.unit ?? '', 40, false), stops };
    }
    if (isRecord(raw) && raw.type === 'classes') {
        const legend = object(raw, ['type', 'classes']);
        return {
            type: 'classes',
            classes: entries(legend.classes, LEGEND_CLASSES).map((entry) => {
                const item = object(entry, ['value', 'name', 'color']);
                return {
                    value: number(item.value),
                    name: text(item.name, 80),
                    color: matching(item.color, COLOR_PATTERN).toLowerCase(),
                };
            }),
        };
    }
    return refuse();
}

function readContract(raw) {
    const layer = object(raw, ['title', 'source', 'bounds'], LAYER_FIELDS);
    if ('kind' in layer && layer.kind !== 'raster') refuse();
    const source = readSource(layer.source);
    const [acquiredAt, acquiredFrom, acquiredTo] = DATE_FIELDS
        .map((name) => ((layer[name] ?? null) === null ? '' : moment(layer[name])));
    const mosaic = source.items.length > 1;
    if ((acquiredAt && (mosaic || acquiredFrom || acquiredTo)) || Boolean(acquiredFrom) !== Boolean(acquiredTo)
        || acquiredFrom > acquiredTo) {
        refuse();
    }
    const minZoom = integer('min_zoom' in layer ? layer.min_zoom : 0, 0, MAX_ZOOM);
    const maxZoom = integer('max_zoom' in layer ? layer.max_zoom : MAX_ZOOM, 0, MAX_ZOOM);
    const visible = 'visible' in layer ? layer.visible : true;
    if (minZoom > maxZoom || typeof visible !== 'boolean') refuse();
    return {
        title: text(layer.title, 160),
        source,
        acquiredAt,
        acquiredFrom,
        acquiredTo,
        bounds: readBounds(layer.bounds),
        minZoom,
        maxZoom,
        opacity: number('opacity' in layer ? layer.opacity : 1, 0, 1),
        visible,
        order: (layer.order ?? null) === null ? null : integer(layer.order, 0, MAX_ORDER),
        attribution: text('attribution' in layer ? layer.attribution : '', 200, false),
        legend: readLegend(layer.legend),
    };
}

/** A layer that keeps the contract, or null. A key the contract doesn't know refuses it. */
export function readRasterLayer(raw) {
    try {
        return readContract(raw);
    } catch (error) {
        if (error instanceof LayerRefused) {
            return null;
        }
        throw error;
    }
}

/**
 * The layers of a map, from the bottom one up.
 *
 * A map answers with more about a layer than the contract has, such as who added it, so only the contract's
 * own fields are read. A map in an answer has no layer ids, and its layers are named by their place.
 */
export function readMapLayers(raw) {
    const seen = new Set ();
    const layers = (Array.isArray(raw) ? raw : []).flatMap((entry, index) => {
        if (!isRecord(entry)) {
            return [];
        }
        const layer = readRasterLayer(Object.fromEntries(Object.entries(entry).filter(([name]) => LAYER_FIELDS.includes(name))));
        const id = typeof entry.id === 'string' && LAYER_ID_PATTERN.test(entry.id) ? entry.id : `layer-${index + 1}`;
        if (!layer || seen.has(id)) {
            return [];
        }
        seen.add(id);
        const token = entry.tile_token;
        return [{ ...layer, id, tileToken: typeof token === 'string' && TOKEN_PATTERN.test(token) ? token : '' }];
    });
    // The sort is stable, so layers without a place keep the order they came in.
    return layers.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
}

/** The tile address OpenLayers fills in. The token is the only thing in it that came from a map. */
export function mapLayerTileTemplate(tileToken) {
    return `${MAP_LAYER_TILE_PATH}?token=${encodeURIComponent(tileToken)}&z={z}&x={x}&y={y}`;
}

/** The token a tile address was made with, to tell an answer to an old one from an answer to this one. */
export function mapLayerTileToken(url) {
    return new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('token') ?? '';
}

/* -------------------------------------------------------------------------- */
/* Dates and legends */
/* -------------------------------------------------------------------------- */

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** When a layer's imagery is from: a moment to sort and compare by, and words. Null for undated data. */
export function layerDate(layer) {
    if (layer.acquiredAt) {
        const at = Date.parse(layer.acquiredAt);
        return { at, label: DAY.format(at) };
    }
    if (!layer.acquiredFrom) {
        return null;
    }
    const from = Date.parse(layer.acquiredFrom);
    const to = Date.parse(layer.acquiredTo);
    const [first, last] = [DAY.format(from), DAY.format(to)];
    return { at: (from + to) / 2, label: first === last ? first : `${first} to ${last}` };
}

/** Whether two layers' colors mean the same, so one legend serves both. Neither having one is not the same legend. */
export function sameLegend(left, right) {
    return left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right);
}

/** The layers' legends, each once, with the titles of the layers it is for. */
export function layerLegends(layers) {
    const found = [];
    for (const { legend, title } of layers) {
        const known = found.find((entry) => sameLegend(entry.legend, legend));
        if (known) {
            known.titles.push(title);
        } else if (legend) {
            found.push({ legend, titles: [title] });
        }
    }
    return found;
}

/** A ramp as a CSS gradient. Every color in it was checked to be a hex color. */
export function rampGradient({ min, max, stops }) {
    const place = (value) => `${Math.round(((value - min) / (max - min)) * 1000) / 10}%`;
    return `linear-gradient(to right, ${stops.map((stop) => `${stop.color} ${place(stop.value)}`).join(', ')})`;
}

/* -------------------------------------------------------------------------- */
/* Basemaps */
/* -------------------------------------------------------------------------- */

/** The backgrounds a reader can choose: the ones on offer, the map's own, and none. */
export function basemapOptions(offered, current) {
    const names = (Array.isArray(offered) ? offered : [])
        .filter((name) => typeof name === 'string' && TILESET_PATTERN.test(name) && name !== NO_BASEMAP);
    return [...new Set([...names, ...(current && current !== NO_BASEMAP ? [current] : []), NO_BASEMAP])]
        .map((id) => ({ id, label: basemapName(id) }));
}

export function basemapName(id) {
    return Object.prototype.hasOwnProperty.call(BASEMAP_NAMES, id) ? BASEMAP_NAMES[id] : id;
}

/* -------------------------------------------------------------------------- */
/* How one reader has a map set, kept in this browser. Only what differs from the map is kept. */
/* -------------------------------------------------------------------------- */

export const NO_CHOICES = { basemap: '', layers: {} };
export const MAX_REMEMBERED_MAPS = 50;

const storageKey = (userId) => `simplechat.mapLayers.${userId}`;

function browserStore() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
        return null;
    }
}

function readChoices(raw) {
    const layers = {};
    for (const [id, choice] of Object.entries(isRecord(raw.layers) ? raw.layers : {})) {
        if (!isRecord(choice)) continue;
        const { visible, opacity } = choice;
        layers[id] = {
            ...(typeof visible === 'boolean' ? { visible } : {}),
            ...(typeof opacity === 'number' && opacity >= 0 && opacity <= 1 ? { opacity } : {}),
        };
    }
    const compare = readCompareChoice(raw.compare);
    return { basemap: typeof raw.basemap === 'string' ? raw.basemap : '', layers, ...(compare ? { compare } : {}) };
}

function readAll(store, userId) {
    try {
        const raw = JSON.parse(store?.getItem(storageKey(userId)) ?? 'null');
        return isRecord(raw)
            ? Object.fromEntries(Object.entries(raw).flatMap(([mapId, entry]) => (isRecord(entry)
                ? [[mapId, { ...readChoices(entry), at: typeof entry.at === 'number' ? entry.at : 0 }]]
                : [])))
            : {};
    } catch {
        return {};
    }
}

/** Whether the map looks different from how it was made. A pair that isn't being compared now doesn't count. */
export function hasChoices(choices) {
    return Boolean(choices.basemap) || Object.keys(choices.layers).length > 0 || Boolean(choices.compare?.on);
}

export function readMapLayerChoices(userId, mapId, store = browserStore()) {
    const all = userId ? readAll(store, userId) : {};
    return Object.prototype.hasOwnProperty.call(all, mapId) ? readChoices({ ...all[mapId] }) : NO_CHOICES;
}

export function saveMapLayerChoices(userId, mapId, choices, store = browserStore(), now = Date.now()) {
    if (!userId || !store) {
        return;
    }
    const { [mapId]: _previous, ...others } = readAll(store, userId);
    const kept = Object.entries({ ...others, ...(hasChoices(choices) || choices.compare ? { [mapId]: { ...choices, at: now } } : {}) })
        .sort(([, left], [, right]) => right.at - left.at)
        .slice(0, MAX_REMEMBERED_MAPS);
    try {
        if (kept.length) store.setItem(storageKey(userId), JSON.stringify(Object.fromEntries(kept)));
        else store.removeItem(storageKey(userId));
    } catch {
        /* A full or locked-down browser keeps the choice until the map is closed. */
    }
}

/** The choices with one layer changed. What matches the map again is forgotten. */
export function chooseLayer(choices, layer, change) {
    const next = { ...choices.layers[layer.id], ...change };
    if (next.visible === layer.visible) delete next.visible;
    if (next.opacity === layer.opacity) delete next.opacity;
    const { [layer.id]: _previous, ...others } = choices.layers;
    return { ...choices, layers: Object.keys(next).length ? { ...others, [layer.id]: next } : others };
}

/** The choices with another background. Choosing the map's own is the same as choosing none. */
export function chooseBasemap(choices, basemap, mapBasemap) {
    return { ...choices, basemap: basemap === mapBasemap ? '' : basemap };
}

/** The layers as this reader sees them. While two are compared, only those two are shown. */
export function shownLayers(layers, choices, pair = null) {
    return layers.map((layer) => ({
        ...layer,
        shown: pair
            ? layer.id === pair.left || layer.id === pair.right
            : choices.layers[layer.id]?.visible ?? layer.visible,
        shownOpacity: choices.layers[layer.id]?.opacity ?? layer.opacity,
    }));
}

/* ------------------------------------------------------------------------ */
/* Comparing two layers                                                     */
/* ------------------------------------------------------------------------ */

export const DIVIDER_START = 0.5;
export const DIVIDER_STEP = 0.02;
export const DIVIDER_LARGE_STEP = 0.1;

const LAYER_REFERENCE = /^(?:L-[0-9]{4,7}|layer-[0-9]{1,2})$/;

/** A pair an action or a link named, or null. The two sides are never the same layer. */
export function readComparePair(raw) {
    if (!isRecord(raw)) {
        return null;
    }
    const { left, right } = raw;
    return typeof left === 'string' && typeof right === 'string' && left !== right
        && LAYER_REFERENCE.test(left) && LAYER_REFERENCE.test(right)
        ? { left, right }
        : null;
}

/** A compare setting kept in the browser, or null when it can't be used. */
export function readCompareChoice(raw) {
    const pair = readComparePair(raw);
    if (!pair || !isRecord(raw)) {
        return null;
    }
    const { on, position } = raw;
    return {
        ...pair,
        on: on === true,
        position: typeof position === 'number' && position >= 0 && position <= 1 ? position : DIVIDER_START,
    };
}

/** The layers that can be compared: the ones this reader can load. */
export function comparableLayers(layers) {
    return layers.filter((layer) => layer.tileToken);
}

/** The layers that have a date, oldest first. Layers of one date stay in the order they lie on the map. */
export function datedLayers(layers) {
    return comparableLayers(layers)
        .flatMap((layer) => {
            const date = layerDate(layer);
            return date ? [{ layer, ...date }] : [];
        })
        .sort((left, right) => left.at - right.at);
}

/** Oldest on the left and newest on the right, or the bottom and top layers when the dates don't say. */
function startingPair(layers) {
    const dated = datedLayers(layers).map((entry) => entry.layer);
    const from = dated.length > 1 ? dated : comparableLayers(layers);
    return from.length > 1 ? { left: from[0].id, right: from[from.length - 1].id } : null;
}

/** The layer to stand in on a side, beside the one that stays: the closest in date, and older on the left where it can be. */
function standIn(layers, stays, side) {
    const others = comparableLayers(layers).filter((layer) => layer.id !== stays);
    const anchor = datedLayers(layers).find((entry) => entry.layer.id === stays);
    const dated = datedLayers(others);
    if (!anchor || dated.length === 0) {
        return (side === 'left' ? others[0] : others[others.length - 1]).id;
    }
    const inOrder = dated.filter((entry) => (side === 'left' ? entry.at <= anchor.at : entry.at >= anchor.at));
    return (inOrder.length ? inOrder : dated)
        .reduce((best, entry) => (Math.abs(entry.at - anchor.at) < Math.abs(best.at - anchor.at) ? entry : best))
        .layer.id;
}

/** The pair to show for these layers, or null when there are fewer than two to compare. */
export function resolveComparePair(layers, wanted) {
    const usable = comparableLayers(layers);
    if (usable.length < 2) {
        return null;
    }
    const has = (id) => usable.some((layer) => layer.id === id);
    if (!wanted || (!has(wanted.left) && !has(wanted.right)) || wanted.left === wanted.right) {
        return startingPair(layers);
    }
    return {
        left: has(wanted.left) ? wanted.left : standIn(layers, wanted.right, 'left'),
        right: has(wanted.right) ? wanted.right : standIn(layers, wanted.left, 'right'),
    };
}

/** The pair with a layer put on one side. Choosing the other side's layer swaps the two. */
export function putOnSide(pair, side, id) {
    const other = side === 'left' ? 'right' : 'left';
    return pair[other] === id
        ? { left: pair.right, right: pair.left }
        : { ...pair, [side]: id };
}

/** Where a key moves the divider to, or null for a key it doesn't use. */
export function dividerAfterKey(position, key, shift = false) {
    const step = shift ? DIVIDER_LARGE_STEP : DIVIDER_STEP;
    const moved = {
        ArrowLeft: position - step, ArrowDown: position - step, ArrowRight: position + step, ArrowUp: position + step,
        PageDown: position - DIVIDER_LARGE_STEP, PageUp: position + DIVIDER_LARGE_STEP, Home: 0, End: 1,
    }[key];
    return moved === undefined ? null : clampPosition(moved);
}

/** A place across the map, inside it and without rounding dust. */
export function clampPosition(position) {
    return Math.round(Math.max(0, Math.min(1, position)) * 1000) / 1000;
}
