#!/usr/bin/env python3
"""Read-only probe of the App Store Connect API with the workflow's key: which
endpoints answer and which refuse (and exactly how), to find what an
"A required agreement is missing or has expired" (403) refusal is about.

Prints, for each GET: the path (IDs replaced), the HTTP status, and Apple's
error objects in full when refused (code, title, detail, links, meta); when
answered, a short summary with no names in it (counts, build numbers and
states, certificate and profile types and expiry dates).

Uses KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID from the environment.
Usage: asc_probe.py <bundle-id>
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import jwt  # PyJWT

API = "https://api.appstoreconnect.apple.com"


def token() -> str:
    now = int(time.time())
    with open(os.environ["KEY_PATH"], encoding="utf-8") as f:
        key = f.read()
    return jwt.encode(
        {"iss": os.environ["ASC_ISSUER_ID"], "iat": now, "exp": now + 900, "aud": "appstoreconnect-v1"},
        key, algorithm="ES256", headers={"kid": os.environ["ASC_KEY_ID"], "typ": "JWT"},
    )


TOKEN = token()


def get(path: str):
    request = urllib.request.Request(API + path, headers={"Authorization": f"Bearer {TOKEN}"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            return error.code, json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            return error.code, {"raw": raw.decode(errors="replace")[:300]}
    except Exception as error:  # network trouble: say so and carry on
        return 0, {"raw": repr(error)[:300]}


def shown(path: str) -> str:
    """The path with the app's ID (a long number) replaced."""
    return re.sub(r"(?<=[/=])\d{6,}", "{id}", path)


def summary(path: str, data) -> str:
    items = data.get("data")
    if isinstance(items, dict):
        items = [items]
    if not isinstance(items, list):
        return json.dumps(data)[:200]
    count = data.get("meta", {}).get("paging", {}).get("total", len(items))
    details = []
    for item in items[:10]:
        a = item.get("attributes", {})
        kind = item.get("type")
        if kind == "builds":
            details.append(f"{a.get('version')} {a.get('processingState')} uploaded {a.get('uploadedDate', '')[:16]} expired={a.get('expired')}")
        elif kind == "certificates":
            details.append(f"{a.get('certificateType')} until {str(a.get('expirationDate'))[:10]}")
        elif kind == "profiles":
            details.append(f"{a.get('profileType')} {a.get('profileState')} until {str(a.get('expirationDate'))[:10]}")
        elif kind == "betaGroups":
            details.append(f"internal={a.get('isInternalGroup')}")
        elif kind in ("apps", "bundleIds"):
            details.append(str(a.get("bundleId") or a.get("identifier")))
        elif kind == "users":
            details.append(f"roles={a.get('roles')}")
        else:
            details.append(str(kind))
    return f"{count} item(s)" + (": " + "; ".join(details) if details else "")


def probe(label: str, path: str):
    status, data = get(path)
    line = f"{status}  {label:44s} GET {shown(path)}"
    if 200 <= status < 300:
        print(f"{line}\n       {summary(path, data)}")
    else:
        print(line)
        for error in data.get("errors", [data]):
            print("       " + json.dumps(error, ensure_ascii=False)[:900])
    return status, data


def main() -> int:
    bundle = sys.argv[1]
    print(f"App Store Connect probe (again), {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())}\n")
    print("Developer side (certificates, identifiers, profiles):")
    probe("bundle ID", f"/v1/bundleIds?{urllib.parse.urlencode({'filter[identifier]': bundle, 'limit': 5})}")
    probe("certificates", "/v1/certificates?limit=20&fields[certificates]=certificateType,expirationDate")
    probe("profiles", "/v1/profiles?limit=20&fields[profiles]=profileType,profileState,expirationDate")
    probe("devices", "/v1/devices?limit=1&fields[devices]=platform")

    print("\nApp Store Connect side (apps, builds, TestFlight):")
    probe("territories (nothing of ours)", "/v1/territories?limit=1")
    status, data = probe("the app, by bundle ID",
                         f"/v1/apps?{urllib.parse.urlencode({'filter[bundleId]': bundle, 'fields[apps]': 'bundleId'})}")
    probe("any app", "/v1/apps?limit=1&fields[apps]=bundleId")
    app = None
    if 200 <= status < 300:
        app = next((a["id"] for a in data.get("data", []) if a.get("attributes", {}).get("bundleId") == bundle), None)
    if app:
        probe("the app itself", f"/v1/apps/{app}?fields[apps]=bundleId")
        probe("its latest builds", f"/v1/builds?filter[app]={app}&sort=-uploadedDate&limit=3"
              "&fields[builds]=version,uploadedDate,processingState,expired")
        probe("its TestFlight groups", f"/v1/apps/{app}/betaGroups?limit=5&fields[betaGroups]=isInternalGroup")
        probe("its pre-release versions", f"/v1/apps/{app}/preReleaseVersions?limit=1")
        probe("its App Store versions", f"/v1/apps/{app}/appStoreVersions?limit=1")
        probe("its app infos", f"/v1/apps/{app}/appInfos?limit=1")
        probe("its price schedule", f"/v1/apps/{app}/appPriceSchedule")
        probe("its in-app purchases", f"/v1/apps/{app}/inAppPurchasesV2?limit=1")
        probe("its build uploads", f"/v1/apps/{app}/buildUploads?limit=1")
        probe("its beta app review details", f"/v1/apps/{app}/betaAppReviewDetail")
        probe("its beta license agreement", f"/v1/apps/{app}/betaLicenseAgreement")
    else:
        print("       (no app ID: skipping the app's own endpoints)")
    probe("users (roles only)", "/v1/users?limit=5&fields[users]=roles")
    probe("the old agreements endpoint", "/v1/agreements")
    return 0


if __name__ == "__main__":
    sys.exit(main())
