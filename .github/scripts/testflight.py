"""testflight.py exists <bundle-id>          Is there an app record? Writes exists=true/false.
testflight.py invite <bundle-id> <build>  Wait for Apple, then give the account holder the build.
Prints no names or emails, because these logs are public."""
import os
import sys
import time
import urllib.parse

import register_bundle_id as asc


def call(method, path, body=None):
    asc.TOKEN = asc.make_token()
    status, data = asc.call(method, path, body)
    if status >= 300:
        raise SystemExit(f"::error title=App Store Connect::{method} {path.split('?')[0]} ({status}): {asc.errors(data)}")
    return data.get("data")


def find_app(bundle):
    apps = call("GET", "/apps?" + urllib.parse.urlencode({"filter[bundleId]": bundle, "limit": 10}))
    return next((a for a in apps if a["attributes"]["bundleId"] == bundle), None)


def exists(bundle):
    found = find_app(bundle) is not None
    print("::notice title=App record::" + ("Found" if found else f"Missing. Create it in App Store Connect with {bundle}, then run this again."))
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write(f"exists={'true' if found else 'false'}\n")


def invite(bundle, number):
    app = find_app(bundle)["id"]
    groups = call("GET", f"/apps/{app}/betaGroups?limit=50")
    group = next((g for g in groups if g["attributes"]["isInternalGroup"]), None)
    if group is None:
        group = call("POST", "/betaGroups", {"data": {
            "type": "betaGroups",
            "attributes": {"name": "Team", "isInternalGroup": True, "hasAccessToAllBuilds": True},
            "relationships": {"app": {"data": {"type": "apps", "id": app}}}}})
        print("Made an internal group.")
    if not call("GET", f"/betaGroups/{group['id']}/betaTesters?limit=10"):
        owner = next(u for u in call("GET", "/users?limit=200") if "ACCOUNT_HOLDER" in u["attributes"]["roles"])["attributes"]
        call("POST", "/betaTesters", {"data": {
            "type": "betaTesters",
            "attributes": {"email": owner["username"], "firstName": owner["firstName"], "lastName": owner["lastName"]},
            "relationships": {"betaGroups": {"data": [{"type": "betaGroups", "id": group["id"]}]}}}})
        print("Added the account holder.")
    for _ in range(50):
        builds = call("GET", "/builds?" + urllib.parse.urlencode({"filter[app]": app, "filter[version]": number}))
        state = builds[0]["attributes"]["processingState"] if builds else "not listed yet"
        print(time.strftime("%H:%M:%S"), state, flush=True)
        if state == "VALID":
            print(f"::notice title=TestFlight::Build {number} is ready to install.")
            return
        if state in ("FAILED", "INVALID"):
            raise SystemExit(f"::error title=TestFlight::Apple rejected build {number} ({state}).")
        time.sleep(30)
    raise SystemExit("::warning title=TestFlight::Apple is still processing the build.")


{"exists": exists, "invite": invite}[sys.argv[1]](*sys.argv[2:])
