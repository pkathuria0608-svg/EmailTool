# EmailTool: Sales Agent

A single-page sales email agent for Knowlarity. It:

- **Writes templates** from your company values, products and proof points (Claude generates 2–5 variants per goal, region, language and tone).
- **Sends emails** to customers one by one from your own Gmail, with merge fields (`{{first_name}}`, `{{company}}`, `{{cta}}`).
- **Tracks** every email sent, replies (by checking the Gmail thread), and link clicks.

## How it runs

The page runs as a **Claude artifact**. It uses the Claude artifact runtime (`window.claude`) for:

| Capability | Used for |
|---|---|
| `db` | Company profile, templates, sent-email log and tracked links (shared storage) |
| `sample` | Generating templates with Claude |
| `mcp` → Gmail (`send_message`, `get_thread`) | Sending email and checking for replies |
| `mcp` → Bitly (`create_short_link`, `link_clicks_summary`) | Short links and click counts (optional) |

The declaration is in [`app/capabilities.json`](app/capabilities.json). If you open `app/index.html` directly in a browser, it shows the interface but can't send or save anything without the Claude runtime.

Live version: https://claude.ai/artifact/QTAQmotnecKG7KYPisVQKi

## Repo layout

```
app/index.html          The whole app (HTML, CSS, JS in one file)
app/capabilities.json   Capabilities the artifact declares
seed/company.json       Starting company profile (stored at config/company)
seed/templates.json     Three starter templates (stored at templates/<id>)
```

## Data model (artifact db)

- `config/company`: name, website, about, values[], products[], proof[], tone, sender name/title/phone, opt-out line
- `templates/<id>`: name, goal, region, language, angle, subject, body, ctaLabel, ctaUrl, createdAt
- `sends/<id>`: email, first, company, template, campaign, subject, sentAt, status (`sent` | `failed` | `unknown`), gmailId, threadId, viewUrl, links[], replied, repliedAt
- `links/<bitlink>`: bitlink, short, long, url, campaign, template, sendId (per-recipient links only), clicks, checkedAt

## Link tracking

- **UTM tags (always on):** `utm_source=sales_agent`, `utm_medium=email`, `utm_campaign`, `utm_content` (template) and `utm_term` (a random send ID, never the email address). Clicks show up in your website analytics.
- **Bitly (optional):** one short link per campaign, or one per recipient so you can see who clicked. Click counts refresh from the Tracking tab.
- **Opens are not tracked.** Gmail removes the external images that open tracking relies on.

## Limits

- Gmail allows about 500 sends a day on personal accounts and 2,000 on Workspace. The app sends at most 200 per batch, about one per second.
- When a send's outcome is unclear (a timeout, for example), it's logged as `unknown`. Check Gmail Sent before resending.
