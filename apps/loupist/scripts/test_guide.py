"""Finder ranking for scripts/guide.py: heading hits first, then body text."""

import importlib.util
import io
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def load_guide():
    spec = importlib.util.spec_from_file_location(
        "loupist_guide", ROOT / "scripts/guide.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GuideFinderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.guide = load_guide()

    def test_optional_trailing_s_matches_either_way(self):
        term_in = self.guide.term_in
        self.assertTrue(term_in("tabs", "browser tab"))
        self.assertTrue(term_in("tab", "browser tabs"))
        self.assertTrue(term_in("defaults", "world default"))
        self.assertFalse(term_in("as", "a cat"))

    def test_heading_hits_sort_before_body_and_truncation_names_the_cap(self):
        hits = [(0, "heading")] + [(1, f"body-{index}") for index in range(14)]
        shown = self.guide.present(hits)
        self.assertEqual(shown[0], "heading")
        self.assertEqual(len(shown), 13)
        self.assertEqual(shown[-1], self.guide.MORE)
        self.assertEqual(len(self.guide.present(hits[:12])), 12)

    def listed(self, query):
        guide = self.guide
        files = guide.git_files()
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            guide.find_sections(guide.readable_guides(files), query)
        return buffer.getvalue().splitlines()

    def test_world_defaults_and_browser_tabs_surface_the_owning_sections(self):
        world = self.listed("world defaults")
        self.assertEqual(world[-1], self.guide.MORE)
        page = set(world[:-1])
        self.assertIn(
            "docs/runtime/providers.md#shared-providers-and-world-processing", page
        )
        self.assertIn("docs/knowledge/world-search.md#world-building-model", page)
        tabs = self.listed("browser tabs")
        self.assertIn("docs/ui/evidence-browser.md#evidence-and-the-browser", tabs)
        self.assertIn("docs/ui/workspace-panel.md#workspace-panel", tabs)
        self.assertLessEqual(
            len([line for line in tabs if line != self.guide.MORE]), 12
        )

    def test_a_miss_still_names_the_code_search(self):
        with self.assertRaises(SystemExit) as raised:
            self.listed("zzznomatchtoken")
        self.assertIn("rg -n", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
