"""One-off sign-in for tools/gsc_report.py, run on your own computer.

1. In Google Cloud, create an OAuth client ID of type "Desktop app" and
   download its JSON file.
2. pip install google-auth-oauthlib
3. python tools/gsc_auth.py path/to/client_secret_....json
4. A browser opens: sign in with the Google account that owns the property in
   Search Console and allow read-only access.

It copies the base64 text to the clipboard (Windows) and prints it. Store it as
the environment variable GSC_OAUTH_B64 where the weekly task runs. It is a
password: never commit it or paste it anywhere public.
"""
import base64, json, subprocess, sys

from google_auth_oauthlib.flow import InstalledAppFlow

SCOPE = "https://www.googleapis.com/auth/webmasters.readonly"

if len(sys.argv) != 2:
    sys.exit("Usage: python tools/gsc_auth.py path/to/client_secret.json")

flow = InstalledAppFlow.from_client_secrets_file(sys.argv[1], scopes=[SCOPE])
# prompt=consent makes Google always return a refresh token.
c = flow.run_local_server(port=0, prompt="consent", access_type="offline")
if not c.refresh_token:
    sys.exit("Google returned no refresh token; remove the app's access at myaccount.google.com/permissions and try again.")
blob = base64.b64encode(json.dumps({
    "client_id": c.client_id, "client_secret": c.client_secret, "refresh_token": c.refresh_token,
}).encode()).decode()
try:
    subprocess.run("clip", input=blob.encode(), check=True, shell=True)
    print("Copied to the clipboard. Paste it as GSC_OAUTH_B64.")
except Exception:
    print("Copy this as GSC_OAUTH_B64:\n" + blob)
