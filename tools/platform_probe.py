#!/usr/bin/env python3
"""Which platforms GO publishes ahead of time: NextService and UnionDepartures at
Union now, and Schedule/Trip tracks (scheduled vs actual) for past days' trips.
Run by .github/workflows/platform-probe.yml; needs METROLINX_API_KEY."""
import json, os, sys, time
from datetime import datetime, timedelta
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from zoneinfo import ZoneInfo
UP = "https://api.openmetrolinx.com/OpenDataAPI/api/V1"
KEY = os.environ["METROLINX_API_KEY"].strip()
TOR = ZoneInfo("America/Toronto")
def get(path):
    try:
        with urlopen(Request(f"{UP}{path}?key={KEY}", headers={"Accept": "application/json"}), timeout=30) as r:
            return json.loads(r.read())
    except HTTPError as e:
        return {"error": e.code}
    except Exception as e:
        return {"error": str(e)}
st = sys.argv[1] if len(sys.argv) > 1 else "UN"
print("== NextService", st)
if os.environ.get("SKIPLIVE"): st = None
b = get(f"/Stop/NextService/{st}") if st else {}
for l in ((b.get("NextService") or {}).get("Lines") or []):
    print(l.get("TripNumber"), l.get("LineCode"), l.get("ScheduledDepartureTime"), "sched=", repr(l.get("ScheduledPlatform")), "actual=", repr(l.get("ActualPlatform")))
print("== UnionDepartures")
b = get("/ServiceUpdate/UnionDepartures/All") if st else {}
for t in ((b.get("AllDepartures") or {}).get("Trip") or []):
    print(t.get("TripNumber"), t.get("Time"), t.get("Service"), "plat=", repr(t.get("Platform")))
today = datetime.now(TOR)
for back in [0, 1, 7, 14, 30]:
    day = (today - timedelta(days=back)).strftime("%Y%m%d")
    for n in ["9004", "9008", "9310", "1015", "9316", "1021", "1323"]:
        b = get(f"/Schedule/Trip/{day}/{n}")
        if "error" in b: print(day, n, b); continue
        tt = b.get("Trips"); trips = tt if isinstance(tt, list) else ((tt or {}).get("Trip") or [])
        if isinstance(trips, dict): trips = [trips]
        for t in trips[:1]:
            stops = t.get("Stops") or []
            print(day, n, [(s.get("Code"), (s.get("Track") or {}).get("Scheduled"), (s.get("Track") or {}).get("Actual")) for s in stops][:20])
        if not trips: print(day, n, "none", (b.get("Metadata") or {}).get("ErrorCode"))
