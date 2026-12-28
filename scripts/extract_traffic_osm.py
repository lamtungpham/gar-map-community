#!/usr/bin/env python3
"""Build the ODbL traffic snapshot from a Geofabrik public Vietnam OSM PBF."""
import argparse
import json
import re
from pathlib import Path

import osmium


def speed(value):
    return int(value) if re.fullmatch(r"[1-9][0-9]{0,2}", value) and int(value) <= 150 else 0


def speed_on(tags, direction):
    for key in (f"maxspeed:motorcycle:{direction}", "maxspeed:motorcycle",
                f"maxspeed:{direction}", "maxspeed"):
        if key in tags:
            return speed(tags[key])
    return 0


def heading(value):
    if re.fullmatch(r"[0-9]{1,3}", value) and int(value) <= 360:
        return (int(value) + 180) % 360
    cardinal = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
                "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
    return round((cardinal.index(value) * 22.5 + 180) % 360) if value in cardinal else -1


def loc(location):
    return [round(location.lat * 1e5), round(location.lon * 1e5)]


class Enforcement(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.refs = set()
        self.records = []

    def relation(self, relation):
        tags = relation.tags
        kind = {"maxspeed": 1, "traffic_signals": 2}.get(tags.get("enforcement"))
        if tags.get("type") != "enforcement" or not kind:
            return
        members = {role: [m.ref for m in relation.members if m.type == "n" and m.role == role]
                   for role in ("from", "device", "to")}
        if len(members["device"]) != 1 or len(members["from"]) != 1 or len(members["to"]) > 1:
            return
        self.refs.update(ref for refs in members.values() for ref in refs)
        limit = 0 if any("conditional" in k and k.startswith("maxspeed") for k, _ in tags) else speed(tags.get("maxspeed", ""))
        self.records.append((kind, relation.id, limit, members))


class Traffic(osmium.SimpleHandler):
    def __init__(self, relations):
        super().__init__()
        self.relations = relations
        self.points = []
        self.ways = []
        self.refs = {}
        self.road_nodes = set()

    def node(self, node):
        tags = node.tags
        if node.id in self.relations.refs:
            self.refs[node.id] = loc(node.location)
        kind = 0
        if tags.get("highway") == "speed_camera":
            kind = 1
        elif tags.get("railway") == "level_crossing":
            kind = 4
        elif tags.get("barrier") == "toll_booth" or tags.get("highway") == "toll_gantry":
            kind = 5
        else:
            kind = {"VN:R.420": 6, "VN:P.125": 7}.get(tags.get("traffic_sign"), 0)
        if not kind:
            return
        direction = tags.get("direction", "")
        bearing = heading(direction)
        if direction and bearing < 0 and direction != "both":
            return
        if kind in (6, 7) and bearing < 0:
            return
        limit = 0 if any("conditional" in k and k.startswith("maxspeed") for k, _ in tags) else speed(tags.get("maxspeed", ""))
        self.points.append([kind, node.id, *loc(node.location), limit, bearing, 1, [], []])

    def way(self, way):
        tags = way.tags
        if tags.get("highway") not in ("motorway", "trunk", "primary", "secondary", "tertiary",
                                       "unclassified", "residential", "living_street",
                                       "motorway_link", "trunk_link", "primary_link", "secondary_link",
                                       "tertiary_link", "service"):
            return
        self.road_nodes.update(node.ref for node in way.nodes if node.ref in self.relations.refs)
        if any(k.startswith("maxspeed:") and ("conditional" in k or "lanes" in k) for k, _ in tags):
            return
        fwd, back = speed_on(tags, "forward"), speed_on(tags, "backward")
        oneway = tags.get("oneway")
        if oneway in ("yes", "1", "true") or (oneway is None and tags.get("junction") == "roundabout"):
            back = 0
        elif oneway == "-1":
            fwd = 0
        elif oneway not in (None, "no", "0", "false"):
            return
        if not (fwd or back) or not all(n.location.valid() for n in way.nodes):
            return
        self.ways.append([fwd, back, way.id, [v for n in way.nodes for v in loc(n.location)]])

    def finish(self):
        related_nodes = set()
        for kind, relation_id, limit, members in self.relations.records:
            device = members["device"][0]
            start = members["from"][0]
            end = members["to"]
            if start not in self.road_nodes:
                continue
            if not all(ref in self.refs for ref in (device, start, *end)):
                continue
            related_nodes.add(device)
            self.points.append([kind, -relation_id, *self.refs[device], limit, -1, 2,
                                self.refs[start], self.refs[end[0]] if end else []])
        self.points = [p for p in self.points if p[0] != 1 or p[1] not in related_nodes]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with osmium.io.Reader(str(args.pbf)) as reader:
        timestamp = reader.header().get("osmosis_replication_timestamp")
    if not timestamp:
        parser.error("The source PBF must provide its replication timestamp.")

    relations = Enforcement()
    relations.apply_file(str(args.pbf))
    traffic = Traffic(relations)
    traffic.apply_file(str(args.pbf), locations=True, idx="sparse_mem_array")
    traffic.finish()
    with args.output.open("w") as out:
        out.write('{"updatedAt":' + json.dumps(timestamp) + ',"points":[\n')
        out.write(",\n".join(json.dumps(p, separators=(",", ":")) for p in traffic.points))
        out.write('\n],"ways":[\n')
        out.write(",\n".join(json.dumps(w, separators=(",", ":")) for w in traffic.ways))
        out.write("\n]}\n")


if __name__ == "__main__":
    main()
