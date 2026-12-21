"""Weekly Google Search Console summary for getmyfinance.app.

Used by the weekly SEO article task. Prints JSON: totals, top queries and pages
for the last 28 days (Search Console data lags ~3 days) with the change from
the 28 days before, and lists of article opportunities.

Credentials: a Google service account that has been added as a user on the
Search Console property. Give its JSON key in one of these environment
variables (never commit it, the repo is public):
  GSC_SA_KEY_B64  the key file, base64-encoded
  GSC_SA_KEY      the key file's JSON text
Optional: GSC_SITE  the property, e.g. "sc-domain:getmyfinance.app" or
"https://getmyfinance.app/". Without it the first property the account can
see that mentions getmyfinance.app is used.

Needs: pip install google-auth requests
"""
import base64, datetime as dt, json, os, sys

from google.oauth2 import service_account
from google.auth.transport.requests import AuthorizedSession

SCOPE = "https://www.googleapis.com/auth/webmasters.readonly"
API = "https://searchconsole.googleapis.com/webmasters/v3"


def creds():
    raw = os.environ.get("GSC_SA_KEY")
    b64 = os.environ.get("GSC_SA_KEY_B64")
    if not raw and b64:
        raw = base64.b64decode(b64).decode("utf-8")
    if not raw:
        sys.exit("No Search Console key: set GSC_SA_KEY_B64 or GSC_SA_KEY in the environment.")
    return service_account.Credentials.from_service_account_info(json.loads(raw), scopes=[SCOPE])


def pick_site(s):
    if os.environ.get("GSC_SITE"):
        return os.environ["GSC_SITE"]
    r = s.get(f"{API}/sites")
    r.raise_for_status()
    sites = [e["siteUrl"] for e in r.json().get("siteEntry", []) if "getmyfinance.app" in e["siteUrl"]]
    if not sites:
        sys.exit("The service account can't see a getmyfinance.app property. Add its email as a user in Search Console.")
    sites.sort(key=lambda u: not u.startswith("sc-domain:"))  # prefer the Domain property
    return sites[0]


def query(s, site, start, end, dims, limit=1000, country=None):
    body = {"startDate": start.isoformat(), "endDate": end.isoformat(), "dimensions": dims, "rowLimit": limit}
    if country:
        body["dimensionFilterGroups"] = [{"filters": [{"dimension": "country", "operator": "equals", "expression": country}]}]
    from urllib.parse import quote
    r = s.post(f"{API}/sites/{quote(site, safe='')}/searchAnalytics/query", json=body)
    r.raise_for_status()
    return r.json().get("rows", [])


def rows_by_key(rows):
    return {tuple(r["keys"]): r for r in rows}


def main():
    s = AuthorizedSession(creds())
    site = pick_site(s)
    end = dt.date.today() - dt.timedelta(days=3)
    start = end - dt.timedelta(days=27)
    pend = start - dt.timedelta(days=1)
    pstart = pend - dt.timedelta(days=27)

    def summarise(dims, limit, country=None):
        cur = query(s, site, start, end, dims, limit, country)
        prev = rows_by_key(query(s, site, pstart, pend, dims, limit, country))
        out = []
        for r in cur:
            p = prev.get(tuple(r["keys"]), {})
            out.append({
                "key": r["keys"][0] if len(r["keys"]) == 1 else r["keys"],
                "clicks": r["clicks"], "impressions": r["impressions"],
                "ctr": round(r["ctr"], 4), "position": round(r["position"], 1),
                "impressions_prev": p.get("impressions", 0), "clicks_prev": p.get("clicks", 0),
            })
        out.sort(key=lambda x: -x["impressions"])
        return out

    queries = summarise(["query"], 1000)
    pages = summarise(["page"], 200)
    query_page = summarise(["query", "page"], 1000)
    nz_queries = summarise(["query"], 500, "nzl")

    tot = lambda rows, k: sum(r[k] for r in rows)
    report = {
        "site": site,
        "period": [start.isoformat(), end.isoformat()],
        "previous_period": [pstart.isoformat(), pend.isoformat()],
        "totals": {"clicks": tot(queries, "clicks"), "impressions": tot(queries, "impressions"),
                   "clicks_prev": tot(queries, "clicks_prev"), "impressions_prev": tot(queries, "impressions_prev")},
        # Seen on page 2+ (position 8-40) with some demand: a better page could rank.
        "striking_distance": [q for q in queries if 8 <= q["position"] <= 40 and q["impressions"] >= 5][:40],
        # Seen often but rarely clicked: title/description or page fit is off.
        "low_ctr": [q for q in queries if q["impressions"] >= 30 and q["ctr"] < 0.02 and q["position"] <= 15][:25],
        # Growing demand compared with the previous 28 days.
        "rising": sorted([q for q in queries if q["impressions"] >= 5 and q["impressions"] >= 2 * max(q["impressions_prev"], 1)],
                         key=lambda q: -(q["impressions"] - q["impressions_prev"]))[:25],
        "top_queries": queries[:60],
        "top_queries_nz": nz_queries[:40],
        "pages": pages[:60],
        "query_page": query_page[:150],
    }
    json.dump(report, sys.stdout, indent=1)


if __name__ == "__main__":
    main()
