"""What a refused request (HTTP 400 or 422) allows.

The rule of the chat, `mayDropAField` in mobile-client/agent-core.js, for the
voice mode. The three patterns are the same text there and here, which
src/lib/__tests__/refused-request.test.ts checks: change both.
"""

import re

ORDER = r"no user query|roles? must alternate|conversation roles|system message must|last message must"
FIELD = r"reasoning|effort|think|stream_options|include_usage|chat_template_kwargs|(unknown|unrecogni[sz]ed|unexpected|extra|unsupported)\W+(\w+\W+)?(field|param|argument|input|key|name)|input should be|not one of"
MESSAGES = r"messages\W+(must|cannot|is|are|array|required|too)|too many messages|context (length|window|size)|maximum context|input length|prompt is too long"


def may_drop_a_field(answer: str, says_why: bool = False) -> bool:
    """May the same conversation be asked again with fewer fields?

    `says_why`: the server always passes the reason on (LU Cloud), so it has
    to name a field. Another server may refuse a field without a word.
    """
    if re.search(ORDER, answer, re.IGNORECASE):
        return False
    if re.search(FIELD, answer, re.IGNORECASE):
        return True
    return not says_why and not re.search(MESSAGES, answer, re.IGNORECASE)
