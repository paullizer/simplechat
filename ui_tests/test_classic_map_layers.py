# test_classic_map_layers.py
"""
UI test for imagery layers on the classic interface's maps.
Version: 1.0.427
Implemented in: 1.0.427

The shared map viewer's real template and scripts, and the script that draws maps in classic messages, run in Chromium
with the vendored OpenLayers, against synthetic maps and tiles. This test ensures that both draw imagery layers, list
them with dates and legends, keep what a reader sets to that reader, renew an expired tile token by reading the map
again, and say why a layer can't be drawn while the rest of the map stays.
"""

import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ui_tests.fixtures.map_layers import CLASSES, RAMP, TileRoute, layer, tile_token  # noqa: E402
from ui_tests.fixtures.shared_map_history import MAP_ID, TILE, SharedMapHistoryServer  # noqa: E402
from ui_tests.test_shared_map_viewer_history import ORIGIN, STATIC, TYPES, viewer_page  # noqa: E402

pytestmark = pytest.mark.ui
SCREENSHOTS = os.environ.get("SIMPLECHAT_DOC_SCREENSHOTS", "")
TEMPLATE = (
    "/api/azure-maps/tile?token=ui-test&api-version=2024-04-01&tilesetId=microsoft.base.road"
    "&zoom={z}&x={x}&y={y}&tileSize=256&language=en-US&view=Auto"
)
CHAT = """<!doctype html><html lang="en" data-bs-theme="light"><head><meta charset="utf-8"><title>Chat</title>
<link rel="stylesheet" href="/static/css/bootstrap.min.css"><link rel="stylesheet" href="/static/css/bootstrap-icons.css">
<link rel="stylesheet" href="/static/css/chats.css"><link rel="stylesheet" href="/static/css/openlayers/ol.css"></head>
<body><div id="message" class="p-3" style="max-width: 44rem"><div class="inline-visualizations-container d-none"></div></div>
<script src="/static/js/openlayers/ol.js"></script></body></html>"""


class World:
    def __init__(self, page):
        self.page = page
        self.maps = SharedMapHistoryServer()
        self.tiles = TileRoute()
        self.token = "first"
        self.renews = False
        self.reads = 0
        self.artifact = None
        self.background = []
        self.problems = []
        page.on("pageerror", lambda error: self.problems.append(str(error)))
        page.route("**/*", self.answer)
        page.set_viewport_size({"width": 1360, "height": 1000})

    def layers(self):
        return [
            layer(1, "Natural color, 24 Aug", token=self.token, items=["SCENE_A", "SCENE_B"]),
            layer(2, "Vegetation, 24 Aug", token=self.token, legend=RAMP, opacity=0.8),
            layer(3, "Land cover", token=self.token, legend=CLASSES, visible=False),
        ]

    def renew(self):
        """Every read after the first answers with a new token."""
        if self.renews and self.reads > 1:
            self.token = "second"

    def answer(self, route):
        request = route.request
        path = urlsplit(request.url).path
        tile = self.tiles.answer(request.url)
        if tile:
            image = tile[0] == 200
            route.fulfill(
                status=tile[0], content_type="image/webp" if image else "application/json",
                body=tile[1] if image else json.dumps(tile[1]),
            )
        elif path == f"/maps/{MAP_ID}":
            route.fulfill(content_type="text/html", body=viewer_page().replace("<head>", "<head><script>window.current_user_id = 'reader-1'</script>"))
        elif path == "/chat":
            route.fulfill(content_type="text/html", body=CHAT)
        elif path == "/static/js/chat/chat-citations.js":
            # The one function the maps use, without the rest of the chat page behind it.
            route.fulfill(content_type="text/javascript", body=(
                "export const fetchAgentCitationArtifact = async (conversation, id) => (await fetch(`/artifact/${id}`)).json();"
            ))
        elif path.startswith("/artifact/"):
            self.reads += 1
            self.renew()
            route.fulfill(json=self.artifact())
        elif path.startswith("/static/"):
            asset = (STATIC / path[len("/static/"):]).resolve()
            assert STATIC.resolve() in asset.parents, path
            route.fulfill(content_type=TYPES.get(asset.suffix, "application/octet-stream"), body=asset.read_bytes())
        elif path.endswith("/events"):
            route.fulfill(content_type="text/event-stream", body="retry: 60000\n\n")
        elif path == "/api/azure-maps/tile" or path.startswith("/api/shared-maps/tiles/"):
            self.background.append(request.url)
            route.fulfill(content_type="image/png", body=TILE)
        else:
            answered = self.maps.answer(request.method, request.url, None)
            if answered is None:
                self.problems.append(f"{request.method} {path}")
                route.abort()
                return
            body = answered[1]
            if path.endswith("/snapshot"):
                self.reads += 1
                self.renew()
                body = {**body, "basemaps": ["microsoft.base.road", "microsoft.imagery"], "layers": self.layers()}
            route.fulfill(status=answered[0], content_type="application/json", body=json.dumps(body))

    def until(self, condition, message):
        for _ in range(80):
            if condition():
                return
            self.page.wait_for_timeout(50)
        raise AssertionError(message)


@pytest.fixture
def world(page):
    made = World(page)
    yield made
    assert made.problems == []


def open_viewer(world):
    world.page.goto(f"{ORIGIN}/maps/{MAP_ID}?conversation_id=conv-1")
    imagery = world.page.get_by_role("region", name="Imagery")
    expect(imagery.get_by_role("listitem")).to_have_count(3)
    return imagery


def citation(world, **extra):
    shown = [{name: value for name, value in entry.items() if name not in ("id", "status", "created_version", "updated_version")}
             for entry in world.layers()[1:2]]
    return {
        "function_name": "create_map_visualization", "success": True, **extra,
        "function_result": {
            "success": True, "render_type": "azure_maps_openlayers",
            "map_payload": {
                "title": "Harbor vegetation", "map_provider": "azure_maps", "tileset_id": "microsoft.base.road",
                "tile_url_template": TEMPLATE, "tile_attribution": "Synthetic tiles", "markers": [], "paths": [], "areas": [],
                "layers": shown, "view": {"fit_to_features": True, "max_zoom": 15},
            },
        },
    }


def show_message(world, *citations):
    world.page.goto(f"{ORIGIN}/chat")
    world.page.evaluate(
        """async (citations) => {
            const { renderInlineAzureMaps } = await import('/static/js/chat/chat-inline-maps.js');
            await renderInlineAzureMaps(document.getElementById('message'), citations, 'message-1', 'conv-1');
        }""",
        list(citations),
    )
    return world.page.locator("#message")


def test_the_viewer_lists_and_draws_the_imagery(world):
    imagery = open_viewer(world)
    page = world.page
    rows = imagery.get_by_role("listitem")
    expect(rows.nth(0)).to_contain_text("Land cover")
    expect(rows.nth(2)).to_contain_text("20 Aug 2026 to 24 Aug 2026 · 2 scenes")
    world.until(lambda: len(world.tiles.tokens()) == 2, "the two shown layers load, and the hidden one doesn't")
    legend = page.get_by_role("region", name="Legend")
    expect(legend.get_by_role("img", name="Colors from -0.2 NDVI to 0.8 NDVI")).to_be_visible()
    expect(legend).not_to_contain_text("Trees")
    imagery.get_by_role("checkbox", name=re.compile("Land cover")).check()
    expect(legend).to_contain_text("Trees")
    expect(page.locator("#shared-map-imagery-credits")).to_have_text("Synthetic Sentinel data")
    if SCREENSHOTS:
        page.wait_for_timeout(900)
        page.screenshot(path=str(Path(SCREENSHOTS) / "classic-viewer.png"))


def test_choices_in_the_viewer_are_kept_for_the_reader(world):
    imagery = open_viewer(world)
    page = world.page
    slider = imagery.get_by_role("slider", name="Opacity of Vegetation, 24 Aug")
    expect(slider).to_have_value("80")
    slider.focus()
    slider.press("ArrowLeft")
    slider.press("ArrowLeft")
    expect(slider).to_have_value("70")
    expect(slider).to_be_focused()
    imagery.get_by_role("checkbox", name=re.compile("Natural color")).uncheck()
    page.get_by_role("radio", name="None").check()
    page.reload()
    imagery = page.get_by_role("region", name="Imagery")
    expect(imagery.get_by_role("slider", name="Opacity of Vegetation, 24 Aug")).to_have_value("70")
    expect(imagery.get_by_role("checkbox", name=re.compile("Natural color"))).not_to_be_checked()
    expect(page.get_by_role("radio", name="None")).to_be_checked()
    assert not any("/none/" in url for url in world.background)

    page.get_by_role("button", name="Reset background and imagery").click()
    expect(imagery.get_by_role("slider", name="Opacity of Vegetation, 24 Aug")).to_have_value("80")
    expect(page.get_by_role("radio", name="Road")).to_be_checked()
    assert page.evaluate("Object.keys(localStorage).filter((key) => key.startsWith('simplechat.mapLayers.'))") == []
    assert world.maps.writes == []


def test_the_viewer_renews_an_expired_token(world):
    world.tiles.expired = {tile_token(number, "first") for number in (1, 2, 3)}
    world.renews = True
    world.page.goto(f"{ORIGIN}/maps/{MAP_ID}?conversation_id=conv-1")
    world.until(lambda: {tile_token(1, "second"), tile_token(2, "second")} <= world.tiles.tokens(), "both layers get a new token")
    world.page.wait_for_timeout(400)
    assert world.reads <= 3


def test_a_layer_that_fails_says_so_and_can_be_tried_again(world):
    world.tiles.broken = {2}
    row = open_viewer(world).get_by_role("listitem").filter(has_text="Vegetation, 24 Aug")
    expect(row).to_contain_text("The imagery catalog couldn't draw this tile.")
    world.tiles.broken = set()
    row.get_by_role("button", name="Try loading Vegetation, 24 Aug again").click()
    expect(row).not_to_contain_text("Try again")


def test_a_message_map_draws_imagery_alone(world):
    message = show_message(world, citation(world))
    expect(message).to_contain_text("Imagery: 1")
    world.until(lambda: world.tiles.asked, "the imagery loads")
    # The layer is about a seventh of a degree across, so a map that opened on it asks for close-up tiles.
    world.until(lambda: max(int(query["z"]) for query in world.tiles.asked) >= 10, "the map opens on its imagery")
    message.get_by_text("Layers (1 imagery)").click()
    expect(message.get_by_role("img", name="Colors from -0.2 NDVI to 0.8 NDVI")).to_be_visible()
    message.get_by_role("radio", name="Satellite").check()
    world.until(lambda: any("tilesetId=microsoft.imagery" in url for url in world.background), "the satellite background loads")
    if SCREENSHOTS:
        world.page.wait_for_timeout(900)
        message.screenshot(path=str(Path(SCREENSHOTS) / "classic-message.png"))


def test_a_message_map_renews_an_expired_token_from_the_stored_map(world):
    world.tiles.expired = {tile_token(2, "first")}
    world.artifact = lambda: citation(world)
    world.renews = True
    show_message(world, citation(world, artifact_id="artifact-1"))
    world.until(lambda: tile_token(2, "second") in world.tiles.tokens(), "the layer gets a new token")
    assert world.reads == 2, "Once to show the map and once for the new token."


def test_a_message_map_that_cannot_be_read_again_says_what_to_do(world):
    world.tiles.expired = {tile_token(2, "first")}
    message = show_message(world, citation(world))
    message.get_by_text("Layers (1 imagery)").click()
    expect(message).to_contain_text("Reload the page to see it again.")


def test_change_cards_say_what_happened_to_the_imagery(world):
    def change(action, **result):
        return {"function_name": "add_map_layer", "function_result": {
            "success": True, "render_type": "shared_map_change", **result,
            "shared_map": {"map_id": MAP_ID, "title": "Harbour survey", "action": action, "version": 4},
        }}

    message = show_message(
        world, change("add_layer", layer_changes={"added": 1}), change("remove_layer", layer_changes={"removed": 1}),
        change("update_map", basemap="microsoft.imagery"),
    )
    for text in ("Added an imagery layer", "Removed an imagery layer", "Set the background to Satellite"):
        expect(message).to_contain_text(text)
