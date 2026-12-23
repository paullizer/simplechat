// map-layers-view.js
// A map's imagery in the classic interface: drawing the tiles, and the controls for the background, each layer and
// the legends. The shared map viewer and the maps in messages both use it.
//
// Tiles are fetched rather than set as an image address, because an image that fails doesn't say why, and why
// matters: an expired token means the map should be read again, and anything else is shown beside the layer. A layer
// that fails never stops the rest of the map from drawing. createMapImagery is the classic copy of V2's mapImagery.ts.
//
// Every title, name and attribution is action output, so it is only ever written with textContent.

import {
    chooseBasemap, chooseLayer, hasChoices, layerDate, layerLegends, mapLayerTileTemplate, mapLayerTileToken, NO_CHOICES,
    rampGradient, readMapLayerChoices, saveMapLayerChoices, shownLayers,
} from './map-layers.js';

/** OpenLayers' TileState.ERROR. */
const TILE_FAILED = 3;
/** Web Mercator ends here, and a layer's bounds can go to the poles. */
const MERCATOR_LATITUDE = 85.05;
/** A class list longer than this starts closed. */
const OPEN_CLASSES = 12;
const BUSY_RETRY_MILLISECONDS = 5000;
const FAILED_MESSAGE = 'Some of this imagery could not be loaded.';
const EXPIRED_MESSAGE = 'This imagery can no longer be loaded here. Reload the page to see it again.';

/** Whose imagery is on the map, each named once. It is on the map itself because the licences ask for that. */
export function layerCredits(layers) {
    return [...new Set(layers.filter((layer) => layer.shown && layer.tileToken && layer.attribution).map((layer) => layer.attribution))]
        .join(' · ');
}

export function layerExtent(ol, layer) {
    const [west, south, east, north] = layer.bounds;
    const latitude = (value) => Math.max(-MERCATOR_LATITUDE, Math.min(MERCATOR_LATITUDE, value));
    return [...ol.proj.fromLonLat([west, latitude(south)]), ...ol.proj.fromLonLat([east, latitude(north)])];
}

/**
 * Keep a map's imagery drawn. `onExpired` asks for the map to be read again, once for each token that runs out,
 * and answers whether it will be.
 * `onProblem` is told what went wrong with a layer, or an empty string once it is fine again.
 */
export function createMapImagery(ol, olMap, { onExpired, onProblem }) {
    const drawn = new Map();
    const timers = new Set();
    let disposed = false;

    const expired = (id, entry) => {
        if (entry.waiting) {
            return;
        }
        // A new token that never worked would only bring another one like it.
        if (entry.untried) {
            onProblem(id, EXPIRED_MESSAGE);
            return;
        }
        entry.waiting = onExpired();
        if (!entry.waiting) onProblem(id, EXPIRED_MESSAGE);
    };

    const load = async (id, tile, url, lastTry = false) => {
        // An answer to an address this layer no longer uses, or from before it was tried again, says nothing about it.
        const round = drawn.get(id)?.round;
        const current = () => {
            const entry = drawn.get(id);
            return !disposed && entry?.round === round && entry?.token === mapLayerTileToken(url) ? entry : null;
        };
        try {
            const response = await fetch(url, { credentials: 'same-origin' });
            if (response.ok) {
                const picture = await response.blob();
                const image = tile.getImage();
                // OpenLayers has dropped the tile, and its image with it.
                if (!image) return;
                const address = URL.createObjectURL(picture);
                const release = () => URL.revokeObjectURL(address);
                image.addEventListener('load', release, { once: true });
                image.addEventListener('error', release, { once: true });
                image.src = address;
                const entry = current();
                if (entry) entry.untried = false;
                return;
            }
            const body = await response.json().catch(() => null);
            const entry = current();
            if (response.status === 503 && entry && !lastTry) {
                const timer = window.setTimeout(() => {
                    timers.delete(timer);
                    void load(id, tile, url, true);
                }, BUSY_RETRY_MILLISECONDS);
                timers.add(timer);
                return;
            }
            if (entry && (body?.error_code === 'token_expired' || body?.error_code === 'token_invalid')) {
                expired(id, entry);
            } else if (entry) {
                onProblem(id, typeof body?.error === 'string' && body.error ? body.error : FAILED_MESSAGE);
            }
        } catch {
            if (current()) onProblem(id, FAILED_MESSAGE);
        }
        tile.setState(TILE_FAILED);
    };

    const add = (layer) => {
        const source = new ol.source.XYZ({
            url: mapLayerTileTemplate(layer.tileToken),
            minZoom: layer.minZoom,
            maxZoom: layer.maxZoom,
            tileLoadFunction: (tile, url) => void load(layer.id, tile, url),
        });
        const olLayer = new ol.layer.Tile({
            source,
            extent: layerExtent(ol, layer),
            // Without this OpenLayers fills a far-out view with a great many of the layer's smallest-scale tiles.
            ...(layer.minZoom > 0 ? { minZoom: layer.minZoom - 1 } : {}),
        });
        const entry = { layer: olLayer, source, token: layer.tileToken, waiting: false, untried: false, round: 0 };
        drawn.set(layer.id, entry);
        olMap.addLayer(olLayer);
        return entry;
    };

    const remove = (id) => {
        const entry = drawn.get(id);
        if (entry) {
            olMap.removeLayer(entry.layer);
            drawn.delete(id);
            onProblem(id, '');
        }
    };

    return {
        set(layers) {
            const drawable = layers.filter((layer) => layer.tileToken);
            const wanted = new Set(drawable.map((layer) => layer.id));
            for (const id of [...drawn.keys()]) {
                if (!wanted.has(id)) remove(id);
            }
            drawable.forEach((layer, index) => {
                const entry = drawn.get(layer.id) ?? add(layer);
                if (entry.waiting && entry.token !== layer.tileToken) {
                    Object.assign(entry, { token: layer.tileToken, waiting: false, untried: true });
                    onProblem(layer.id, '');
                    entry.source.setUrl(mapLayerTileTemplate(layer.tileToken));
                }
                entry.layer.setVisible(layer.shown);
                entry.layer.setOpacity(layer.shownOpacity);
                entry.layer.setZIndex(index + 1);
            });
        },
        retry(layerId) {
            const entry = drawn.get(layerId);
            if (!entry) return;
            onProblem(layerId, '');
            entry.untried = false;
            entry.round += 1;
            entry.source.refresh();
        },
        extent(layers) {
            const extents = layers.map((layer) => layerExtent(ol, layer));
            return extents.length
                ? [0, 1, 2, 3].map((side) => Math[side < 2 ? 'min' : 'max'](...extents.map((extent) => extent[side])))
                : null;
        },
        dispose() {
            disposed = true;
            timers.forEach((timer) => window.clearTimeout(timer));
            timers.clear();
            drawn.clear();
        },
    };
}

/* ------------------------------------------------------------------------ */
/* The controls                                                             */
/* ------------------------------------------------------------------------ */

let controlCount = 0;

function make(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
}

function legendNode({ legend, titles }) {
    const name = titles.join(', ');
    if (legend.type === 'ramp') {
        const unit = legend.unit ? ` ${legend.unit}` : '';
        const figure = make('figure', 'mb-2 small w-100');
        const colors = make('div', 'border rounded map-layers-ramp');
        colors.style.background = rampGradient(legend);
        colors.setAttribute('role', 'img');
        colors.setAttribute('aria-label', `Colors from ${legend.min}${unit} to ${legend.max}${unit}`);
        const ends = make('div', 'd-flex justify-content-between text-muted');
        ends.setAttribute('aria-hidden', 'true');
        ends.append(make('span', '', `${legend.min}${unit}`), make('span', '', `${legend.max}${unit}`));
        figure.append(make('figcaption', 'mb-1', name), colors, ends);
        return figure;
    }
    const details = make('details', 'mb-2 small w-100');
    details.open = legend.classes.length <= OPEN_CLASSES;
    const list = make('ul', 'list-unstyled mb-0 mt-1');
    list.append(...legend.classes.map((item) => {
        const row = make('li', 'd-flex align-items-center gap-2');
        const color = make('span', 'border rounded-1 flex-shrink-0 map-layers-swatch');
        color.style.backgroundColor = item.color;
        color.setAttribute('aria-hidden', 'true');
        row.append(color, make('span', '', item.name));
        return row;
    }));
    details.append(make('summary', '', `${name} (${legend.classes.length})`), list);
    return details;
}

/**
 * A map's imagery with its controls, for the shared map viewer and for a map in a message.
 *
 * `elements` are the places to write to: `background`, `imagery`, `legend`, `credits` and `reset`, a button.
 * What someone sets is how they see the map. It changes nothing on the map. `remember` names the person and
 * the map to keep the choices for in this browser; without it they last as long as the page.
 * `onBasemap` is told which background to draw. `onExpired` asks for the map to be read again, and answers
 * whether it will be.
 */
export function createMapLayers({ ol, olMap, elements, remember = null, onBasemap, onExpired }) {
    controlCount += 1;
    const prefix = `map-layers-${controlCount}`;
    const problems = {};
    let choices = remember ? readMapLayerChoices(remember.userId, remember.mapId) : NO_CHOICES;
    let map = { layers: [], basemaps: [], basemap: '' };
    let drawnBasemap = null;

    const shown = () => shownLayers(map.layers, choices);
    const far = (layer) => (olMap.getView().getZoom() ?? 0) <= layer.minZoom - 1;
    const imagery = createMapImagery(ol, olMap, {
        onExpired,
        onProblem(id, message) {
            if ((problems[id] ?? '') === message) return;
            problems[id] = message;
            renderNotes();
        },
    });

    const choose = (next) => {
        choices = next;
        if (remember) saveMapLayerChoices(remember.userId, remember.mapId, choices);
        draw();
    };

    function draw() {
        const layers = shown();
        imagery.set(layers);
        const basemap = map.basemaps.some((option) => option.id === choices.basemap) ? choices.basemap : map.basemap;
        if (basemap !== drawnBasemap) {
            drawnBasemap = basemap;
            onBasemap(basemap);
        }
        elements.reset.classList.toggle('d-none', !hasChoices(choices));
        const credits = layerCredits(layers);
        elements.credits.textContent = credits;
        elements.credits.classList.toggle('d-none', !credits);
        const legends = layerLegends(layers.filter((layer) => layer.shown && layer.tileToken).reverse());
        elements.legend.replaceChildren(...legends.map(legendNode));
        renderNotes();
    }

    /** What is said under a layer. It is written apart from the controls, so a slider being moved stays in place. */
    function renderNotes() {
        shown().forEach((layer) => {
            const note = elements.imagery.querySelector(`[data-layer-note="${layer.id}"]`);
            if (!note) return;
            const problem = layer.shown ? problems[layer.id] : '';
            note.className = `small ${problem ? 'text-danger' : 'text-muted'}`;
            if (!layer.tileToken) {
                note.textContent = 'Imagery layers are turned off, so this one is not drawn.';
            } else if (problem) {
                const again = make('button', 'btn btn-link btn-sm p-0 align-baseline', 'Try again');
                again.type = 'button';
                again.setAttribute('aria-label', `Try loading ${layer.title} again`);
                again.addEventListener('click', () => imagery.retry(layer.id));
                note.replaceChildren(document.createTextNode(`${problem} `), again);
            } else {
                note.textContent = layer.shown && far(layer) ? 'Zoom in to see this layer.' : '';
            }
        });
    }

    function layerRow(layer) {
        const row = make('li', 'mb-2');
        const head = make('div', 'd-flex align-items-start gap-2');
        const check = make('input', 'form-check-input flex-shrink-0');
        check.type = 'checkbox';
        check.id = `${prefix}-${layer.id}`;
        check.checked = Boolean(layer.tileToken) && layer.shown;
        check.disabled = !layer.tileToken;
        const label = make('label', 'form-check-label small flex-grow-1 text-break');
        label.htmlFor = check.id;
        const scenes = layer.source.items.length > 1 ? ` · ${layer.source.items.length} scenes` : '';
        label.append(
            make('span', 'd-block fw-semibold', layer.title),
            make('span', 'd-block text-muted', `${layerDate(layer)?.label ?? 'No date'}${scenes}`),
        );
        const zoom = make('button', 'btn btn-sm btn-link p-0 flex-shrink-0');
        zoom.type = 'button';
        zoom.title = 'Zoom to this layer';
        zoom.setAttribute('aria-label', `Zoom to ${layer.title}`);
        const icon = make('i', 'bi bi-bullseye');
        icon.setAttribute('aria-hidden', 'true');
        zoom.append(icon);
        zoom.addEventListener('click', () => {
            const view = olMap.getView();
            view.fit(layerExtent(ol, layer), {
                padding: [20, 20, 20, 20], maxZoom: Math.min(layer.maxZoom, view.getMaxZoom()), duration: 300,
            });
        });
        head.append(check, label, zoom);

        const opacity = make('div', `d-flex align-items-center gap-2 ps-4${check.checked ? '' : ' d-none'}`);
        const range = make('input', 'form-range');
        range.type = 'range';
        range.min = '0';
        range.max = '100';
        range.step = '5';
        range.value = String(Math.round(layer.shownOpacity * 100));
        range.setAttribute('aria-label', `Opacity of ${layer.title}`);
        const value = make('span', 'small text-muted flex-shrink-0', `${range.value}%`);
        const sayValue = () => {
            value.textContent = `${range.value}%`;
            range.setAttribute('aria-valuetext', `${range.value}%`);
        };
        sayValue();
        opacity.append(range, value);

        check.addEventListener('change', () => {
            opacity.classList.toggle('d-none', !check.checked);
            choose(chooseLayer(choices, layer, { visible: check.checked }));
        });
        range.addEventListener('input', () => {
            sayValue();
            choose(chooseLayer(choices, layer, { opacity: Number(range.value) / 100 }));
        });
        const note = make('div', 'small text-muted');
        note.dataset.layerNote = layer.id;
        note.setAttribute('role', 'status');
        row.append(head, opacity, note);
        return row;
    }

    function renderControls() {
        const options = map.basemaps.map((option) => {
            const row = make('div', 'form-check form-check-inline small mb-0');
            const radio = make('input', 'form-check-input');
            radio.type = 'radio';
            radio.name = `${prefix}-background`;
            radio.id = `${prefix}-background-${option.id}`;
            radio.checked = option.id === drawnBasemap;
            radio.addEventListener('change', () => choose(chooseBasemap(choices, option.id, map.basemap)));
            const label = make('label', 'form-check-label', option.label);
            label.htmlFor = radio.id;
            row.append(radio, label);
            return row;
        });
        elements.background.replaceChildren(...options);
        // The top layer is listed first, as it lies on the map.
        elements.imagery.replaceChildren(...shown().reverse().map(layerRow));
        renderNotes();
    }

    elements.reset.addEventListener('click', () => {
        choose(NO_CHOICES);
        renderControls();
        // The button is gone now, so the keyboard goes on from the background it reset.
        elements.background.querySelector('input:checked')?.focus();
    });
    olMap.on('moveend', renderNotes);

    let listed = '';
    return {
        /** The map as it was last read. */
        update(next) {
            map = next;
            draw();
            // Reading the map again brings new tokens, which are no reason to take a control out of someone's hands.
            const signature = JSON.stringify([
                map.basemaps, map.basemap, map.layers.map((layer) => ({ ...layer, tileToken: Boolean(layer.tileToken) })),
            ]);
            if (signature !== listed) {
                listed = signature;
                renderControls();
            }
        },
        /** What the layers the map shows cover, or null when there are none. */
        extent: () => imagery.extent(map.layers.filter((layer) => layer.visible)),
    };
}
