# Pretty Sus — click with confidence

**Live:** https://prettysus.com · **Source:** https://github.com/Pizzasliced/pretty-sus

A free, privacy-first toolkit that tells anyone, in plain English, whether a link, sender, password, file or IP address is safe. Built and deployed on a serverless AWS stack by **Rakesh Kommanagunta**.

![Pretty Sus landing page](docs/assets/01-landing.png)

## What it does

Paste a link or an email address and nine checks run in parallel, combining into a 0–100 safety score with a clear verdict.

| Check | How |
|---|---|
| Online status & where it really goes | AWS Lambda, with every redirect hop re-validated |
| Domain age & owner | RDAP (the modern WHOIS) |
| Blacklists | VirusTotal + Google Safe Browsing (via Lambda, optional keys) |
| Padlock (TLS certificate) | AWS Lambda |
| Security headers grade | AWS Lambda |
| Email spoofing protection | SPF / DKIM / DMARC over DNS-over-HTTPS |
| Hosting location & abuse reports | ipwho.is + AbuseIPDB (optional key) |
| Address red flags | In-browser: look-alike brands, punycode, risky endings, IP hosts, `@` tricks |

Six more tools sit on the bookshelf: **Email Check, IP Lookup, Password Check** (k-anonymity leak check), **File Check** (hash computed locally), **Threat Feed** (CISA KEV) and **Speed Test**.

## Architecture

![Architecture](docs/assets/architecture.png)

- **Front end:** vanilla HTML/CSS/JavaScript single-page app, no framework, no dependencies.
- **Hosting:** private S3 bucket (Origin Access Control only) behind CloudFront with an ACM certificate, HTTP/2 + HTTP/3, and a security-headers policy.
- **API:** API Gateway HTTP API with CORS locked to the site and throttling (10 req/s, burst 30).
- **Compute:** one Python AWS Lambda function (standard library only).
- **DNS:** Cloudflare.
- **Ops:** AWS Budgets alerts, S3 versioning, Lambda version kept for rollback.

## Security highlights

- **SSRF protection:** public-IP allow-list, DNS pinning (defeats rebinding), manual redirect following with per-hop validation, port allow-list, rejection of credentials/localhost/internal names. Tested against `169.254.169.254`, `127.0.0.1`, decimal-encoded IPs and redirect chains.
- **A+ security headers** on the site itself: CSP, HSTS, frame-ancestors/X-Frame-Options, nosniff, referrer and permissions policies.
- **Abuse controls:** API Gateway throttling, per-visitor rate limit, caching, daily third-party quota guard, cost alarm.
- **Privacy by design:** no accounts, cookies or analytics; passwords never leave the device; files are never uploaded; history is stored locally only.
- **Secrets** live only in Lambda environment variables.

## Repository layout

```
site/      index.html, styles.css, app.js   (the web app)
lambda/    lambda_function.py               (the back end; handler: lambda_function.handler)
deploy/    deploy.sh, headers-policy.json, settings.example.env
docs/      technical report (.docx), screenshots, architecture, design history
```

## Run locally

```bash
cd site && python3 -m http.server 8001
# open http://localhost:8001
```

## Deploy

```bash
cp deploy/settings.example.env deploy/settings.env   # fill in your bucket / distribution
aws login                                           # AWS CLI v2
./deploy/deploy.sh
```

Optional back-end keys (Lambda environment variables): `VT_API_KEY`, `GSB_API_KEY`, `ABUSEIPDB_API_KEY`.

## Documentation

Full technical report: [docs/Pretty-Sus-Technical-Project-Report.docx](docs/Pretty-Sus-Technical-Project-Report.docx). It covers the architecture, security design, scoring model, testing, deployment and lessons learned.

---

Results are a helpful guide, not a guarantee. Only check links and files you are allowed to.
