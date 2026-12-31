"""What a refused request allows: the same cases as the app (A193)."""

import json
from pathlib import Path

import pytest

from lu_voice_loop.config import SessionConfig
from lu_voice_loop.pipeline import build_llm
from lu_voice_loop.refused import may_drop_a_field

CASES = json.loads((Path(__file__).parent / "fixtures" / "refused.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["answer"][:40] or "nothing")
def test_the_rule_is_the_one_of_the_app(case):
    assert may_drop_a_field(case["answer"], says_why=True) is case["cloud"]
    assert may_drop_a_field(case["answer"]) is case["other"]


@pytest.mark.parametrize("url, cloud", [
    ("https://lu-labs.ai/api/inference/v1", True),
    ("http://127.0.0.1:8127/v1", False),
    ("https://lu-labs.ai.example.com/v1", False),
])
async def test_lu_cloud_is_known_by_its_address(url, cloud):
    llm = build_llm(SessionConfig(llm={"base_url": url, "model": "m"}))
    assert llm._is_lu_cloud() is cloud
