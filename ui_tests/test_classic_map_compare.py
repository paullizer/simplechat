# test_classic_map_compare.py
"""
UI test for comparing two imagery layers on the classic interface's shared map page.
Version: 1.0.430
Implemented in: 1.0.430

The shared map page's real template and scripts run in Chromium with the vendored OpenLayers, against a synthetic map
and tiles. This test ensures that each layer is drawn on its own side of the divider, that the divider works by drag and
keyboard without moving the map, that each side's list has the dates in order, that leaving compare brings back the
reader's own layers, that a reply's link opens the comparison it made, and that the page has none of it when comparing
is turned off.
"""

import io
import os
import re
import sys
from pathlib import Path

import pytest
from PIL import Image
from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from ui_tests.fixtures.map_layers import RAMP, layer  # noqa: E402
from ui_tests.fixtures.shared_map_history import MAP_ID  # noqa: E402
from ui_tests.test_classic_map_layers import World, show_message  # noqa: E402
from ui_tests.test_shared_map_viewer_history import ORIGIN, viewer_page  # noqa: E402

pytestmark = pytest.mark.ui
SCREENSHOTS = os.environ.get("SIMPLECHAT_DOC_SCREENSHOTS", "")
JUNE, JULY, AUGUST = "2026-06-10T18:59:11Z", "2026-07-15T18:59:11Z", "2026-08-24T18:59:11Z"


class CompareWorld(World):
    allowed = True

    def layers(self):
        undated = {name: value for name, value in layer(4, "Terrain", token=self.token, visible=False).items() if name != "acquired_at"}
        return [
            layer(1, "Vegetation, August", token=self.token, legend=RAMP, acquired_at=AUGUST),
            layer(2, "Vegetation, June", token=self.token, legend=RAMP, acquired_at=JUNE, visible=False),
            layer(3, "Vegetation, July", token=self.token, legend=RAMP, acquired_at=JULY, visible=False),
            undated,
        ]

    def answer(self, route):
        if route.request.url.split("?")[0] == f"{ORIGIN}/maps/{MAP_ID}":
            page = viewer_page(can_compare=self.allowed)
            route.fulfill(content_type="text/html", body=page.replace("<head>", "<head><script>window.current_user_id = 'reader-1'</script>"))
        else:
            super().answer(route)


@pytest.fixture
def world(page):
    made = CompareWorld(page)
    yield made
    assert made.problems == []


def open_viewer(world, query=""):
    world.page.goto(f"{ORIGIN}/maps/{MAP_ID}?conversation_id=conv-1{query}")
    expect(world.page.get_by_role("region", name="Imagery").get_by_role("listitem")).to_have_count(4)
    return world.page.get_by_role("slider", name="Compare divider")


def compare(world):
    return world.page.get_by_role("button", name="Compare two layers")


def colors(world):
    """Whether the map is brown, blue or green a quarter and three quarters of the way across."""
    box = world.page.locator("#shared-map-canvas").bounding_box()
    picture = Image.open(io.BytesIO(world.page.screenshot())).convert("RGB")
    found = []
    for share in (0.25, 0.75):
        x, y = int(box["x"] + box["width"] * share), int(box["y"] + box["height"] * 0.8)
        red, green, blue = picture.crop((x - 8, y - 8, x + 8, y + 8)).resize((1, 1), Image.BOX).getpixel((0, 0))
        found.append("brown" if red > green + 15 and red > blue + 15 else "blue" if blue > green + 15 else "green" if green > red + 15 else "?")
    return found


def test_each_layer_is_drawn_on_its_own_side_and_the_divider_drags(world):
    divider = open_viewer(world)
    expect(divider).to_have_count(0)
    compare(world).click()
    world.until(lambda: colors(world) == ["blue", "brown"], "June is on the left and August on the right")
    expect(divider).to_have_attribute("aria-valuetext", "50%, 10 Jun 2026 on the left, 24 Aug 2026 on the right")
    expect(world.page.get_by_role("group", name="Left side")).to_contain_text("Vegetation, June")
    if SCREENSHOTS:
        world.page.wait_for_timeout(700)
        world.page.screenshot(path=str(Path(SCREENSHOTS) / "classic-compare.png"))

    world.page.wait_for_timeout(500)
    asked = len(world.tiles.asked)
    frame, handle = world.page.locator("#shared-map-canvas").bounding_box(), divider.bounding_box()
    assert handle["width"] >= 44, "The divider is wide enough for a finger."
    y = handle["y"] + handle["height"] / 2
    world.page.mouse.move(handle["x"] + handle["width"] / 2, y)
    world.page.mouse.down()
    world.page.mouse.move(frame["x"] + frame["width"] * 0.9, y, steps=6)
    world.until(lambda: colors(world) == ["blue", "blue"], "the picture follows while the divider is held")
    world.page.mouse.up()
    expect(divider).to_have_attribute("aria-valuenow", "90")
    world.page.wait_for_timeout(400)
    assert len(world.tiles.asked) == asked, "The map didn't move, so it needs no other tiles."


def test_compare_works_from_the_keyboard(world):
    divider = open_viewer(world)
    compare(world).press("Enter")
    expect(compare(world)).to_be_focused()
    left = world.page.get_by_label("Left", exact=True)
    assert left.locator("option").all_inner_texts() == [
        "10 Jun 2026: Vegetation, June", "15 Jul 2026: Vegetation, July", "24 Aug 2026: Vegetation, August", "Terrain",
    ]
    world.until(lambda: colors(world) == ["blue", "brown"], "both sides are drawn")
    world.page.wait_for_timeout(500)
    asked = len(world.tiles.asked)
    divider.focus()
    for key, value in (("ArrowRight", "52"), ("Shift+ArrowLeft", "42"), ("Home", "0"), ("End", "100"), ("PageDown", "90")):
        divider.press(key)
        expect(divider).to_have_attribute("aria-valuenow", value)
    world.page.wait_for_timeout(400)
    assert len(world.tiles.asked) == asked, "The keys that move the divider don't pan the map."

    # The layer of the other side changes places with it.
    left.select_option(label="24 Aug 2026: Vegetation, August")
    expect(divider).to_have_attribute("aria-valuetext", "90%, 24 Aug 2026 on the left, 10 Jun 2026 on the right")
    expect(left).to_be_focused()


def test_leaving_compare_brings_back_the_readers_layers(world):
    divider = open_viewer(world)
    imagery = world.page.get_by_role("region", name="Imagery")
    july, august = (imagery.get_by_role("checkbox", name=re.compile(name)) for name in ("July", "August"))
    july.check()
    august.uncheck()
    compare(world).click()
    expect(july).to_be_disabled()
    divider.press("Home")

    # The page opened again still compares, with the divider where it was.
    divider = open_viewer(world)
    expect(divider).to_have_attribute("aria-valuenow", "0")
    compare(world).click()
    expect(divider).to_have_count(0)
    expect(july).to_be_checked()
    expect(august).not_to_be_checked()
    assert world.maps.writes == []


def test_a_reply_links_to_the_comparison_it_made(world):
    message = show_message(world, {"function_name": "compare_map_layers", "function_result": {
        "success": True, "render_type": "shared_map_change", "compare": {"left": "L-0003", "right": "L-0001"},
        "shared_map": {"map_id": MAP_ID, "title": "Harbour survey", "action": "compare_layers", "version": 4},
    }})
    expect(message).to_contain_text("Compared two imagery layers")
    address = message.get_by_role("link", name="Open comparison").get_attribute("href")
    divider = open_viewer(world, address.split("conv-1")[1])
    expect(divider).to_have_attribute("aria-valuetext", "50%, 15 Jul 2026 on the left, 24 Aug 2026 on the right")
    kept = "Object.keys(localStorage).filter((key) => key.startsWith('simplechat.mapLayers.'))"
    assert world.page.evaluate(kept) == [], "It isn't the reader's own choice until they change it."
    world.page.get_by_role("button", name="Reset background and imagery").click()
    expect(divider).to_have_count(0)


def test_the_page_has_no_compare_when_it_is_turned_off(world):
    world.allowed = False
    divider = open_viewer(world, "&compare=L-0003,L-0001")
    expect(compare(world)).to_have_count(0)
    expect(divider).to_have_count(0)
