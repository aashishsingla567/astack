---
name: network-devtools-scraping
description: >-
  Scrape dynamic web apps (Facebook, LinkedIn, Twitter, SPAs) that load content
  through GraphQL or REST JSON APIs. Covers monitoring network requests, capturing
  response bodies, decoding Base64 payload IDs (such as Facebook permalinks),
  and extracting timestamps.
---

# Network DevTools scraping

Dynamic web apps often have obfuscated or frequently changing DOM structures, so CSS and XPath selectors break easily. Instead, intercept the raw JSON or GraphQL responses in Chrome DevTools, decode internal IDs, and clean the data.

## Intercept network responses

When you run a browser scraper through a subagent or the chrome-devtools MCP server, follow these steps:

1. Enable the Network domain in DevTools with `Network.enable`. Filter responses by target URL patterns, such as URLs that contain `/api/graphql/`, `/graphql/`, or `/v1/api`.
2. Listen for `Network.responseReceived` events. Capture the `requestId` of each event whose MIME type is `application/json` or whose URL matches a target pattern.
3. Call `Network.getResponseBody` with the captured `requestId` to get the raw string payload.
4. Write each payload to a text file in a temporary folder, for example `captured_graphql_X.json` or `req_X.network-response`.

## Example when two pages overlap

- **Bad** Merge two listings because both say "Desk for sale." This drops a listing when different sellers use the same title.
- **Good** Compare listing IDs across pages. Keep IDs `101` and `102` even if their titles match. Count a second appearance of `101` only once.

## Decode Facebook permalink IDs

Facebook and other platforms often hide permalink IDs in Base64-encoded strings in their GraphQL nodes, for example `id: "UzpfSTEwMDAwMDAwMDAwMDAwMTpWSzoxMDAwMDAwMDAwMDAwMDAwMQ=="`.

To rebuild the direct permalink URL:

1. Extract the encoded Base64 ID from the post or story node.
2. If its length is not a multiple of 4, pad it with `=` signs.
3. Decode the Base64 string.
4. Extract the numeric ID that follows `VK:`. In groups, this is the post permalink identifier.
5. Build the direct link from the group path: `https://www.facebook.com/groups/<group_id>/posts/<permalink_id>/`.

### Python decoder

```python
import base64
import re

def extract_fb_permalink(fb_base64_id, group_id):
    try:
        # Add required padding
        missing_padding = len(fb_base64_id) % 4
        if missing_padding:
            fb_base64_id += '=' * (4 - missing_padding)
        
        decoded = base64.b64decode(fb_base64_id).decode('utf-8', errors='ignore')
        
        # Look for group post marker 'VK:<numeric_id>'
        match = re.search(r'VK:(\d+)', decoded)
        if match:
            post_id = match.group(1)
            return f"https://www.facebook.com/groups/{group_id}/posts/{post_id}/"
            
        # Fallback: look for any 15-18 digit numeric ID
        match_any = re.findall(r'\b\d{15,18}\b', decoded)
        if match_any:
            return f"https://www.facebook.com/groups/{group_id}/posts/{match_any[-1]}/"
    except Exception:
        pass
    return None
```

## Parse dates and timestamps

JSON payloads often store creation times as UNIX epoch timestamps in seconds, for example `creation_time: 1782921968`.

- Look for keys such as `creation_time`, `timestamp`, `created_time`, or `publish_time`.
- Convert the integer timestamp to an ISO or localized date:
  ```python
  import datetime
  dt = datetime.datetime.fromtimestamp(int(timestamp))
  date_str = dt.strftime("%Y-%m-%d")
  ```

## Review the extracted text yourself

Scripts can extract raw text. Complex filter criteria, such as prices, fees, or required features buried in free-form post text, are easier to check by reading the text yourself:

1. Extract the date, link, and full text of each post from the captured responses. The [Facebook parser example](examples/parse_facebook_payload.py) deduplicates by text. Switch to post IDs before using it to count distinct posts.
2. Read the text file in ranges with your file-reading tool. Filter, categorize, and cross-check the posts against the criteria.
3. Write the verified posts into a structured Markdown report.
