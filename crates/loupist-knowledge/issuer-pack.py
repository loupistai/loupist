"""Refresh with python3 issuer-pack.py DIR --fetch. Rebuild offline without --fetch.
Only CC0 structured facts. https://www.wikidata.org/wiki/Wikidata:Licensing
https://www.gleif.org/en/meta/lei-data-terms-of-use
"""
import csv
import gzip
import hashlib
import io
import json
import re
import subprocess
import sys
import zipfile
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlencode

data = Path(__file__).parent / "data"
root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
queries = {
    "listed": "SELECT ?i ?e ?ticker WHERE { ?i p:P414 ?x. ?x ps:P414 ?e; pq:P249 ?ticker. FILTER NOT EXISTS { ?x pq:P582 ?end } FILTER NOT EXISTS { ?x wikibase:rank wikibase:DeprecatedRank } }",
    "lei": "?i wdt:P414 ?e; wdt:P1278 ?v.",
    "labels": '?i wdt:P414 ?e; rdfs:label ?v. FILTER(LANG(?v) IN ("en","ja","zh","ko","fr","de","es","zh-hant","zh-hans","ru","pt","hi","ar","it","nl","sv","th","vi","tr","pl","he","id","ms","zh-tw","zh-cn","yue"))',
    "official": "?i wdt:P414 ?e; wdt:P1448 ?v.",
    "mic": "?i wdt:P7534 ?v.",
}

def fetch(url, name):
    subprocess.run(["curl", "-fsSL", "--retry", "3", url, "-o", root / name], check=True)

if "--fetch" in sys.argv:
    fetch("https://goldencopy.gleif.org/api/v2/golden-copies/publishes/lei2/latest", "gleif.json")
    fetch(json.loads((root / "gleif.json").read_bytes())["data"]["full_file"]["csv"]["url"], "gleif.zip")
    for name, query in queries.items():
        if name != "listed":
            query = "SELECT DISTINCT ?i ?v WHERE { " + query + " }"
        fetch("https://query.wikidata.org/sparql?" + urlencode(dict(query=query, format="json")), name + ".json")

def rows(name):
    for row in json.loads((root / (name + ".json")).read_bytes())["results"]["bindings"]:
        yield row["i"]["value"].split("/")[-1], row

def values(name):
    result = defaultdict(set)
    for q, row in rows(name):
        result[q].add(row["v"]["value"].strip())
    return result

def single(v):
    return next(iter(v)) if len(v) == 1 else ""

def valid_lei(code):
    return re.fullmatch("[A-Z0-9]{18}[0-9]{2}", code) and int("".join(str(int(c,36)) for c in code)) % 97 == 1

lei = values("lei")
mic = values("mic")
venue = json.loads((data / "venues.json").read_bytes())["venues"]
names = values("labels")
for q, v in values("official").items():
    names[q].update(v)
listings = defaultdict(set)
for q, row in rows("listed"):
    e = row["e"]["value"].split("/")[-1]
    exchange = venue.get(e) or single(mic[e])
    ticker = row["ticker"]["value"].strip()
    if re.fullmatch("[A-Z0-9]{4}", exchange) and re.fullmatch("[A-Za-z0-9./_-]{1,32}", ticker):
        listings[q].add((exchange, ticker))
for item in json.loads((data / "global_issuers.v1.json").read_bytes()):
    q = item["id"]
    lei[q] = {item["lei"]}
    names[q].update(a["name"] for a in item["aliases"])
    listings[q].update((venue[l["venue"]], l["ticker"]) for l in item["listings"])

owners = defaultdict(set)
for q in listings:
    if valid_lei(single(lei[q])):
        owners[single(lei[q])].add(q)
with zipfile.ZipFile(root / "gleif.zip") as source:
    with source.open(source.namelist()[0]) as f:
        header = next(csv.reader([f.readline().decode("utf-8-sig")]))
        active = header.index("Entity.EntityStatus")
        for line in f:
            code = line[1:21].decode("ascii", "ignore")
            if code in owners and len(owners[code]) == 1:
                row = next(csv.reader([line.decode()]))
                if len(row) == len(header) and row[active] == "ACTIVE":
                    names[single(owners[code])].add(row[1].strip())

# Reviewed short names, separate from automatic legal-name matching.
for q, extra in json.loads((data / "issuer-spellings.json").read_bytes()).items():
    names[q].update(extra)
items = []
for q in sorted(listings):
    aliases = sorted(n for n in names[q] if 2 <= len(n) <= 160 and n.isprintable())
    if aliases:
        code = single(lei[q])
        items.append([q, code if len(owners[code]) == 1 else "", aliases, sorted(listings[q])])
if len(items) < 7000 or len(owners) < 1500:
    raise ValueError("Incomplete global snapshot")
target = data / "global_issuers.v2.json.gz"
with target.open("wb") as f, gzip.GzipFile(filename="", mode="wb", fileobj=f, mtime=0) as out:
    out.write(json.dumps(items, ensure_ascii=False, separators=(",", ":")).encode())
digest = hashlib.sha256(target.read_bytes()).hexdigest()
Path(str(target) + ".sha256").write_text(digest + "\n")
manifest = {file: hashlib.sha256((root / file).read_bytes()).hexdigest() for file in
            [x + ".json" for x in queries] + ["gleif.zip"]}
manifest["gleif"] = json.loads((root / "gleif.json").read_bytes())["data"]["full_file"]["csv"]["url"]
manifest["digest"] = digest
(data / "issuer-sources.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(len(items), sum(len(i[3]) for i in items), digest)
