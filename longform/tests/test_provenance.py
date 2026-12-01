"""What a render records about the code and the intro that made it (#62, #64)."""
import inspect

from sesh_edit import provenance

INTRO_DIGEST = "08313fdc53ff496287033d6e295be8c45e45c44bf986eb11f124ece7307ec206"  # also pinned in scripts/recipe/recipe.test.ts


def _intro(tmp_path):
    (tmp_path / "intro.webm").write_bytes(b"video")
    (tmp_path / "intro.json").write_bytes(b'{"open_s": 1}')
    (tmp_path / "intro.flac").write_bytes(b"sound")
    return tmp_path / "intro.webm"


def test_intro_digest_matches_the_recipe_scripts(tmp_path):
    assert provenance.intro_digest(_intro(tmp_path)) == INTRO_DIGEST


def test_render_stamp_records_code_and_intro(tmp_path):
    stamp = provenance.render_stamp(_intro(tmp_path))
    assert stamp["intro_digest"] == INTRO_DIGEST
    assert stamp["code"] is None or (len(stamp["code"]["commit"]) == 40 and isinstance(stamp["code"]["dirty"], bool))
    assert provenance.render_stamp(None)["intro_digest"] is None


def test_the_cli_no_longer_bundles_for_sharing():
    from sesh_edit import cli
    src = inspect.getsource(cli)
    assert "--no-share" not in src and "auto_bundle" not in src
