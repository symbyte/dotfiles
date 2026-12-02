import runpy
from pathlib import Path
import tempfile
import unittest


PICKER = runpy.run_path(str(Path(__file__).resolve().parents[1] / "local-bin/.local/bin/a"))


class SavedDirectoriesTest(unittest.TestCase):
    def directories(self, content):
        with tempfile.TemporaryDirectory() as directory:
            layout = Path(directory) / "session-layout.kdl"
            layout.write_text(content)
            return PICKER["saved_directories"](layout)

    def test_relative_panes_inherit_directories_without_matching_templates_or_plugins(self):
        self.assertEqual(self.directories('''layout {
    cwd "/projects"
    tab cwd="codenta/web" {
        pane split_direction="vertical" {
            pane cwd="WT/topic with spaces" {
                start_suspended true
            }
            pane cwd="/external/worktree"
        }
        pane {
            plugin location="zellij:status-bar"
        }
    }
    tab {
        pane
    }
    new_tab_template {
        pane cwd="/not-an-open-pane"
    }
    swap_tiled_layout name="vertical" {
        tab {
            pane cwd="/also-not-an-open-pane"
        }
    }
    swap_floating_layout name="floating" {
        floating_panes {
            pane cwd="/not-open-either"
        }
    }
}
'''), ["/projects/codenta/web/WT/topic with spaces", "/external/worktree", "/projects"])

    def test_quoted_paths_and_kdl_unicode_escapes_are_preserved(self):
        self.assertEqual(self.directories(r'''layout {
    cwd "/projects"
    tab {
        pane cwd="quoted\"{name}\\path"
        pane cwd="unicode\u{1f642}\u{22}\u{5c}\u{a}"
    }
}
'''), ['/projects/quoted"{name}\\path', '/projects/unicode\U0001f642"\\\n'])


if __name__ == "__main__":
    unittest.main()
