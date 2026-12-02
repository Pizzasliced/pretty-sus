"""
CyberScope backend: AWS Lambda (Python 3.12+), behind API Gateway HTTP API.

Handler: lambda_function.handler

Query parameters
  ?url=...                          online check (default; same output as v1)
  ?action=ping                      which optional services are switched on
  ?action=headers&url=...           security-headers grade
  ?action=cert&url=...              TLS certificate details
  ?action=reputation&url=...        VirusTotal + Google Safe Browsing
  ?action=ip&ip=...                 AbuseIPDB report
  ?action=hash&hash=...             VirusTotal file report

Optional environment variables (set in Lambda → Configuration → Environment variables)
  VT_API_KEY          VirusTotal API key (free tier: 4/min, 500/day)
  GSB_API_KEY         Google Safe Browsing API key
  ABUSEIPDB_API_KEY   AbuseIPDB API key (free tier: 1,000/day)
  VT_DAILY_LIMIT      safety cap on VirusTotal calls per day (default 450)

Security notes
  * Every URL we fetch is resolved once, every resolved IP must be public
    ("global"), and we connect to that exact IP (pinned). This blocks
    DNS-rebinding tricks.
  * Redirects are followed manually (max 5) and every hop is re-validated.
  * Only ports 80, 443, 8080 and 8443 are allowed.
  * A simple per-visitor rate limit and an in-memory cache protect the free
    API quotas. These live per Lambda instance, so pair them with API Gateway
    throttling for a hard limit.
"""

import base64
import http.client
import ipaddress
import json
import os
import socket
import ssl
import time
import urllib.error
import urllib.request
from urllib.parse import quote, urljoin, urlsplit

TIMEOUT = 5
MAX_REDIRECTS = 5
ALLOWED_PORTS = {80, 443, 8080, 8443}
USER_AGENT = "WebsiteStatusChecker/2.0 (+security dashboard)"

VT_KEY = os.environ.get("VT_API_KEY", "").strip()
GSB_KEY = os.environ.get("GSB_API_KEY", "").strip()
ABUSE_KEY = os.environ.get("ABUSEIPDB_API_KEY", "").strip()
VT_DAILY_LIMIT = int(os.environ.get("VT_DAILY_LIMIT", "450"))

RATE_LIMIT_PER_MINUTE = 40


# --------------------------------------------------------------------------
# Response helpers
# --------------------------------------------------------------------------
def respond(status, body):
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
        "body": json.dumps(body),
    }


class UserError(Exception):
    """A problem with the request that we can explain to the visitor."""


# --------------------------------------------------------------------------
# Rate limiting and caching (per Lambda instance)
# --------------------------------------------------------------------------
_hits = {}
_cache = {}
_vt_usage = {"day": "", "count": 0}


def rate_limited(source_ip):
    now = time.time()
    window = [t for t in _hits.get(source_ip, []) if now - t < 60]
    window.append(now)
    _hits[source_ip] = window
    if len(_hits) > 5000:  # keep memory small
        _hits.clear()
    return len(window) > RATE_LIMIT_PER_MINUTE


def cache_get(key):
    item = _cache.get(key)
    if item and item[0] > time.time():
        return item[1]
    return None


def cache_set(key, value, ttl=3600):
    if len(_cache) > 1000:
        _cache.clear()
    _cache[key] = (time.time() + ttl, value)


def vt_budget_ok():
    today = time.strftime("%Y-%m-%d", time.gmtime())
    if _vt_usage["day"] != today:
        _vt_usage.update(day=today, count=0)
    if _vt_usage["count"] >= VT_DAILY_LIMIT:
        return False
    _vt_usage["count"] += 1
    return True


# --------------------------------------------------------------------------
# URL validation (SSRF protection)
# --------------------------------------------------------------------------
def parse_url(url):
    """Check the shape of a URL without contacting anything."""
    if not url or len(url) > 2048:
        raise UserError("Enter a valid HTTP or HTTPS URL.")
    parts = urlsplit(url.strip())
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise UserError("Enter a valid HTTP or HTTPS URL.")
    if parts.username or parts.password:
        raise UserError("URLs with a username or password are not allowed.")
    host = parts.hostname.lower().rstrip(".")
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local") or host.endswith(".internal"):
        raise UserError("Local addresses are not allowed.")
    try:
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        raise UserError("Enter a valid HTTP or HTTPS URL.")
    if port not in ALLOWED_PORTS:
        raise UserError("Only ports 80, 443, 8080 and 8443 can be checked.")
    return parts, host, port


def resolve_public(host, port):
    """Resolve a hostname and insist that every address is public."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise UserError("Could not resolve this hostname.")
    ips = []
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if getattr(ip, "ipv4_mapped", None):
            ip = ip.ipv4_mapped
        if not ip.is_global:
            raise UserError("This address points to a private or reserved network.")
        if str(ip) not in ips:
            ips.append(str(ip))
    if not ips:
        raise UserError("Could not resolve this hostname.")
    # Prefer IPv4 (Lambda networking is IPv4 by default).
    ips.sort(key=lambda a: ":" in a)
    return ips[0]


class PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, ip, port, timeout):
        super().__init__(host, port=port, timeout=timeout)
        self._pinned_ip = ip

    def connect(self):
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, ip, port, timeout):
        super().__init__(host, port=port, timeout=timeout, context=ssl.create_default_context())
        self._pinned_ip = ip

    def connect(self):
        sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def fetch_once(url):
    parts, host, port = parse_url(url)
    ip = resolve_public(host, port)
    conn_cls = PinnedHTTPSConnection if parts.scheme == "https" else PinnedHTTPConnection
    conn = conn_cls(host, ip, port, TIMEOUT)
    path = (parts.path or "/") + (("?" + parts.query) if parts.query else "")
    try:
        conn.request("GET", path, headers={
            "User-Agent": USER_AGENT,
            "Range": "bytes=0-0",
            "Accept": "*/*",
        })
        resp = conn.getresponse()
        headers = {k.lower(): v for k, v in resp.getheaders()}
        resp.read(2048)
        return resp.status, headers
    finally:
        conn.close()


def fetch_following_redirects(url):
    """GET a URL, following up to MAX_REDIRECTS redirects, validating every hop."""
    chain = []
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        status, headers = fetch_once(current)
        location = headers.get("location")
        if status in (301, 302, 303, 307, 308) and location:
            chain.append(current)
            current = urljoin(current, location)
            continue
        return status, headers, current, chain
    raise UserError("Too many redirects.")


def network_error_message(exc):
    if isinstance(exc, UserError):
        return str(exc)
    if isinstance(exc, (socket.timeout, TimeoutError)):
        return "The website took too long to respond."
    if isinstance(exc, ssl.SSLCertVerificationError):
        return "The website's security certificate is not valid."
    if isinstance(exc, ssl.SSLError):
        return "A secure connection to the website could not be made."
    if isinstance(exc, ConnectionRefusedError):
        return "The website refused the connection."
    if isinstance(exc, (OSError, http.client.HTTPException)):
        return "Could not connect to the website."
    return "Something went wrong while checking the website."


# --------------------------------------------------------------------------
# Actions
# --------------------------------------------------------------------------
def action_status(params):
    url = (params.get("url") or "").strip()
    parse_url(url)  # bad input → 400
    started = time.perf_counter()
    try:
        status, _headers, final_url, chain = fetch_following_redirects(url)
        elapsed = round((time.perf_counter() - started) * 1000)
        return 200, {
            "action": "status",
            "url": url,
            "online": 200 <= status <= 399,
            "status_code": status,
            "response_time_ms": elapsed,
            "redirect_location": final_url if chain else None,
            "final_url": final_url if chain else None,
            "redirects": len(chain),
        }
    except Exception as exc:  # report as offline, never crash
        elapsed = round((time.perf_counter() - started) * 1000)
        return 200, {
            "action": "status",
            "url": url,
            "online": False,
            "status_code": None,
            "response_time_ms": elapsed,
            "redirect_location": None,
            "error": network_error_message(exc),
        }


HEADER_CHECKS = [
    ("strict-transport-security", "Strict-Transport-Security", "forces browsers to always use the secure https version.", 25),
    ("content-security-policy", "Content-Security-Policy", "limits which scripts can run, blocking many injection attacks.", 25),
    ("x-frame-options", "X-Frame-Options", "stops other sites embedding this one to trick your clicks.", 15),
    ("x-content-type-options", "X-Content-Type-Options", "stops browsers guessing file types in unsafe ways.", 15),
    ("referrer-policy", "Referrer-Policy", "limits how much of your browsing trail is shared with other sites.", 10),
    ("permissions-policy", "Permissions-Policy", "restricts access to camera, microphone, location and more.", 10),
]


def action_headers(params):
    url = (params.get("url") or "").strip()
    parse_url(url)
    key = "headers:" + url
    cached = cache_get(key)
    if cached:
        return 200, cached
    try:
        _status, headers, final_url, _chain = fetch_following_redirects(url)
    except Exception as exc:
        return 200, {"action": "headers", "error": network_error_message(exc)}

    is_https = final_url.lower().startswith("https://")
    csp = headers.get("content-security-policy", "")
    present, missing = [], []
    earned = possible = 0
    for header, name, why, weight in HEADER_CHECKS:
        if header == "strict-transport-security" and not is_https:
            continue
        possible += weight
        ok = header in headers or (header == "x-frame-options" and "frame-ancestors" in csp)
        (present if ok else missing).append({"name": name, "why": why})
        if ok:
            earned += weight
    score = round(earned * 100 / possible) if possible else 0
    grade = "A+" if score >= 90 else "A" if score >= 75 else "B" if score >= 60 else "C" if score >= 45 else "D" if score >= 30 else "F"

    leaks = []
    server = headers.get("server", "")
    if any(ch.isdigit() for ch in server):
        leaks.append(f"Server header reveals software version ({server[:60]}). Attackers use this to look up known bugs.")
    if headers.get("x-powered-by"):
        leaks.append(f"X-Powered-By reveals the technology used ({headers['x-powered-by'][:60]}).")

    result = {"action": "headers", "url": final_url, "score": score, "grade": grade,
              "present": present, "missing": missing, "leaks": leaks}
    cache_set(key, result, ttl=900)
    return 200, result


def action_cert(params):
    url = (params.get("url") or "").strip()
    parts, host, port = parse_url(url)
    if parts.scheme != "https":
        raise UserError("Only https links have certificates.")
    key = f"cert:{host}:{port}"
    cached = cache_get(key)
    if cached:
        return 200, cached
    try:
        ip = resolve_public(host, port)
    except UserError as exc:
        return 200, {"action": "cert", "error": str(exc)}

    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((ip, port), TIMEOUT) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as tls:
                cert = tls.getpeercert()
                tls_version = tls.version()
    except ssl.SSLCertVerificationError as exc:
        result = {"action": "cert", "valid": False, "reason": getattr(exc, "verify_message", None) or "verification failed."}
        cache_set(key, result, ttl=900)
        return 200, result
    except Exception as exc:
        return 200, {"action": "cert", "error": network_error_message(exc)}

    def name_field(seq, field):
        for rdn in seq or ():
            for k, v in rdn:
                if k == field:
                    return v
        return None

    not_before = ssl.cert_time_to_seconds(cert["notBefore"])
    not_after = ssl.cert_time_to_seconds(cert["notAfter"])
    now = time.time()
    result = {
        "action": "cert",
        "valid": True,
        "issuer": name_field(cert.get("issuer"), "organizationName") or name_field(cert.get("issuer"), "commonName"),
        "subject": name_field(cert.get("subject"), "commonName"),
        "not_before": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(not_before)),
        "not_after": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(not_after)),
        "age_days": int((now - not_before) // 86400),
        "days_left": int((not_after - now) // 86400),
        "names_covered": len(cert.get("subjectAltName", ())),
        "tls_version": tls_version,
    }
    cache_set(key, result, ttl=3600)
    return 200, result


def call_json(url, headers=None, body=None):
    """Call a trusted third-party API. Returns (status, parsed_json_or_None)."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT, **(headers or {})})
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status, json.loads(resp.read() or b"null")
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, json.loads(exc.read() or b"null")
        except ValueError:
            return exc.code, None


def virustotal_url(url):
    if not VT_KEY:
        return {"configured": False}
    key = "vt-url:" + url
    cached = cache_get(key)
    if cached:
        return cached
    if not vt_budget_ok():
        return {"configured": True, "error": "Daily VirusTotal limit reached. Try again tomorrow."}
    url_id = base64.urlsafe_b64encode(url.encode()).decode().strip("=")
    status, data = call_json(f"https://www.virustotal.com/api/v3/urls/{url_id}", {"x-apikey": VT_KEY})
    if status == 404:
        result = {"configured": True, "found": False}
    elif status == 200 and data:
        attrs = data["data"]["attributes"]
        result = {"configured": True, "found": True,
                  "stats": attrs.get("last_analysis_stats", {}),
                  "link": f"https://www.virustotal.com/gui/url/{data['data']['id']}"}
    elif status == 429:
        return {"configured": True, "error": "VirusTotal is busy (rate limit). Try again in a minute."}
    else:
        return {"configured": True, "error": "VirusTotal didn't answer."}
    cache_set(key, result)
    return result


def safe_browsing(url):
    if not GSB_KEY:
        return {"configured": False}
    key = "gsb:" + url
    cached = cache_get(key)
    if cached:
        return cached
    body = {
        "client": {"clientId": "cyberscope", "clientVersion": "2.0"},
        "threatInfo": {
            "threatTypes": ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"],
            "platformTypes": ["ANY_PLATFORM"],
            "threatEntryTypes": ["URL"],
            "threatEntries": [{"url": url}],
        },
    }
    status, data = call_json(
        f"https://safebrowsing.googleapis.com/v4/threatMatches:find?key={quote(GSB_KEY)}", body=body)
    if status != 200:
        return {"configured": True, "error": "Google Safe Browsing didn't answer."}
    matches = sorted({m.get("threatType", "UNKNOWN") for m in (data or {}).get("matches", [])})
    result = {"configured": True, "matches": matches}
    cache_set(key, result, ttl=1800)
    return result


def action_reputation(params):
    url = (params.get("url") or "").strip()
    parse_url(url)
    vt = virustotal_url(url)
    gsb = safe_browsing(url)
    if not vt.get("configured") and not gsb.get("configured"):
        return 200, {"action": "reputation", "configured": False}
    return 200, {"action": "reputation", "virustotal": vt, "safebrowsing": gsb}


def action_ip(params):
    raw = (params.get("ip") or "").strip()
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        raise UserError("That isn't a valid IP address.")
    if not ip.is_global:
        raise UserError("Private or reserved IP addresses can't be looked up.")
    if not ABUSE_KEY:
        return 200, {"action": "ip", "configured": False}
    key = f"abuse:{ip}"
    cached = cache_get(key)
    if cached:
        return 200, cached
    status, data = call_json(
        f"https://api.abuseipdb.com/api/v2/check?ipAddress={quote(str(ip))}&maxAgeInDays=90",
        {"Key": ABUSE_KEY, "Accept": "application/json"})
    if status == 429:
        return 200, {"action": "ip", "error": "Daily AbuseIPDB limit reached. Try again tomorrow."}
    if status != 200 or not data:
        return 200, {"action": "ip", "error": "AbuseIPDB didn't answer."}
    d = data.get("data", {})
    result = {
        "action": "ip",
        "score": d.get("abuseConfidenceScore", 0),
        "total_reports": d.get("totalReports", 0),
        "distinct_users": d.get("numDistinctUsers", 0),
        "last_reported": d.get("lastReportedAt"),
        "usage_type": d.get("usageType"),
        "isp": d.get("isp"),
        "domain": d.get("domain"),
        "is_tor": d.get("isTor", False),
    }
    cache_set(key, result)
    return 200, result


def action_hash(params):
    value = (params.get("hash") or "").strip().lower()
    if len(value) not in (32, 40, 64) or any(c not in "0123456789abcdef" for c in value):
        raise UserError("Enter an MD5, SHA-1 or SHA-256 hash.")
    if not VT_KEY:
        return 200, {"action": "hash", "configured": False}
    key = "vt-file:" + value
    cached = cache_get(key)
    if cached:
        return 200, cached
    if not vt_budget_ok():
        return 200, {"action": "hash", "error": "Daily VirusTotal limit reached. Try again tomorrow."}
    status, data = call_json(f"https://www.virustotal.com/api/v3/files/{value}", {"x-apikey": VT_KEY})
    if status == 404:
        result = {"action": "hash", "found": False}
    elif status == 200 and data:
        a = data["data"]["attributes"]
        result = {
            "action": "hash",
            "found": True,
            "stats": a.get("last_analysis_stats", {}),
            "name": a.get("meaningful_name"),
            "type": a.get("type_description"),
            "size": a.get("size"),
            "first_seen": a.get("first_submission_date"),
            "threat_label": (a.get("popular_threat_classification") or {}).get("suggested_threat_label"),
            "link": f"https://www.virustotal.com/gui/file/{value}",
        }
    elif status == 429:
        return 200, {"action": "hash", "error": "VirusTotal is busy (rate limit). Try again in a minute."}
    else:
        return 200, {"action": "hash", "error": "VirusTotal didn't answer."}
    cache_set(key, result)
    return 200, result


def action_ping(_params):
    return 200, {
        "action": "ping",
        "ok": True,
        "features": {
            "virustotal": bool(VT_KEY),
            "safebrowsing": bool(GSB_KEY),
            "abuseipdb": bool(ABUSE_KEY),
        },
    }


ACTIONS = {
    "status": action_status,
    "headers": action_headers,
    "cert": action_cert,
    "reputation": action_reputation,
    "ip": action_ip,
    "hash": action_hash,
    "ping": action_ping,
}


# --------------------------------------------------------------------------
# Entry point
# --------------------------------------------------------------------------
def handler(event, context):
    params = (event or {}).get("queryStringParameters") or {}
    source_ip = (((event or {}).get("requestContext") or {}).get("http") or {}).get("sourceIp", "unknown")

    if rate_limited(source_ip):
        return respond(429, {"error": "Too many checks. Wait a minute and try again."})

    action = (params.get("action") or "status").lower()
    fn = ACTIONS.get(action)
    if not fn:
        return respond(400, {"error": "Unknown action."})
    try:
        status, body = fn(params)
        return respond(status, body)
    except UserError as exc:
        return respond(400, {"error": str(exc), "action": action})
    except Exception:  # never leak internal details
        return respond(500, {"error": "Something went wrong. Please try again.", "action": action})
