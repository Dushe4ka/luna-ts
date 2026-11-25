"""Печатает события хода и сообщения Python-ядра в JSON (эталон совместимости)."""

import json

from luna_core import events as e
from luna_core.messages import Message, Text, Thinking, ToolCall, ToolResult, message_to_dict
from luna_core.usage import Usage

usage = Usage(input=10, output=5, cache_read=2)
request = e.ApprovalRequest(
    "c2", "execute", {"command": "ls"}, "ls", "execute:ls *", ("execute:ls *",)
)
events = [
    e.TurnStarted("t1"),
    e.TextDelta("hi"),
    e.ThinkingDelta("hm"),
    e.ToolStarted("c1", "read_file", {"file_path": "a.py"}, "a.py"),
    e.ToolFinished("c1", "read_file", True, "a.py 1-3", 0.25),
    e.NeedsApproval(request),
    e.TodosUpdated([{"content": "x", "status": "pending"}]),
    e.Notice("warn", "careful"),
    e.UsageUpdate(usage),
    e.Compacted("summary", 4),
    e.BackgroundDone("h1", True, "done"),
    e.ReloadRequested(),
    e.TurnDone(usage, 0.0012, "end"),
    e.TurnError("boom", "server"),
    e.Cancelled(),
]
messages = [
    Message.user("привет"),
    Message.assistant(
        [
            Thinking("t", "sig", "anthropic"),
            Text("ok"),
            ToolCall("c1", "read_file", {"file_path": "a.py"}),
        ]
    ),
    Message.tool_results([ToolResult("c1", (Text("1\tx"),), False, "read_file")]),
]
print(
    json.dumps(
        {
            "events": [e.to_wire(x) for x in events],
            "messages": [message_to_dict(m) for m in messages],
        },
        ensure_ascii=False,
        indent=2,
    )
)
