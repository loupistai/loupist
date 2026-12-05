"""Private Pi RPC fixture for the controlled Source-to-World backlog test."""

import json
import os
from pathlib import Path
import sys
import time


root = Path(__file__).parent
facts = {
    "Ardent Observatory": ("Lumen Telescope", "Ardent Observatory owns Lumen Telescope."),
    "Juniper Press": ("Willow Catalog", "Juniper Press owns Willow Catalog."),
    "Hearth Kitchen": ("Copper Oven", "Hearth Kitchen owns Copper Oven."),
}


for line in sys.stdin:
    call = json.loads(line)
    request = json.loads(Path(os.environ["LOUPIST_PROVIDER_REQUEST_FILE"]).read_text())
    fields = request["schema"]["properties"]
    prompt = "\n".join(message["content"] for message in request["messages"])
    if "extracted_entities" in fields or "edges" in fields:
        source, (target, fact) = next((name, value) for name, value in facts.items() if value[1] in prompt)
        if "extracted_entities" in fields:
            if source == "Hearth Kitchen":
                (root / "slow-map-entered").touch()
                until = time.monotonic() + 40
                while not (root / "release-slow-map").exists():
                    if time.monotonic() >= until:
                        raise RuntimeError("slow Map release never arrived")
                    time.sleep(0.005)
            body = {"extracted_entities": [{"name": name, "entity_type_id": 0} for name in [source, target]]}
        else:
            body = {"edges": [{"source_entity_name": source, "target_entity_name": target, "relation_type": "OWNS", "fact": fact}]}
    else:
        # No fixture entities or facts resolve to earlier ones.
        if "entity_resolutions" not in fields and "duplicate_facts" not in fields:
            raise RuntimeError(f"unexpected inference schema: {list(fields)}")
        body = {key: [] for key in fields}
    Path(os.environ["LOUPIST_PROVIDER_RESULT_FILE"]).write_text(json.dumps({
        "protocol": "loupist-provider/1", "type": "inference", "disposition": "completed",
        "body": body, "usage": {"input": 10, "output": 5},
    }))
    print(json.dumps({"id": call["id"], "type": "response", "success": True,
                      "data": {"disposition": "handled"}}), flush=True)
