---
name: network-devtools-scraping
description: >-
  Scrape dynamic web apps (Facebook, LinkedIn, Twitter, SPAs) that load content
  via GraphQL or REST JSON APIs. Covers monitoring network requests, capturing
  response bodies, decoding Base64 payload IDs (such as Facebook permalinks),
  and extracting timestamps.
---

# Network DevTools Scraping Guide

Dynamic web applications often use complex, obfuscated, or frequently changing DOM structures, making standard CSS/XPath selectors fragile and prone to breaking. This skill instructs how to intercept the raw network responses (JSON/GraphQL) directly from Chrome DevTools, decode internal IDs, and clean the data.

## 1. Network Interception Strategy

When running a browser scraper (using a subagent or chrome-devtools MCP):
1. **Enable Network Interception**: Enable the Network domain in DevTools:
   - Command: `Network.enable`
   - Filter responses by target URL patterns (e.g., URLs containing `/api/graphql/`, `/graphql/`, `/v1/api`, etc.).
2. **Listen to Response Received Event**: 
   - Capture `requestId` from `Network.responseReceived` events where the MIME type is `application/json` or the URL matches target patterns.
3. **Get Response Body**:
   - Use `Network.getResponseBody` with the captured `requestId` to retrieve the raw string payload.
   - Dump these raw payloads to text files (e.g., `captured_graphql_X.json` or `req_X.network-response`) in a temporary workspace folder.

---

## 2. Decoding Facebook Permalink IDs

Facebook and other platforms often obscure permalink IDs using Base64-encoded strings in their GraphQL nodes (e.g., `id: "UzpfSTEwMDAwMzk0ODY3Mjg0ODpWSzoyNzUyOTEzMTcxNjc0MDE3OA=="`).

To reconstruct the working direct permalink URL:
1. Extract the encoded base64 ID from the post/story node.
2. Pad the base64 string to a multiple of 4 using `=` signs if necessary.
3. Decode the base64 string.
4. Extract the numeric ID following `VK:` (which stands for the post permalink identifier in groups).
5. Reconstruct the direct link using the group path: `https://www.facebook.com/groups/<group_id>/posts/<permalink_id>/`.

### Python Decoder Reference
```python
import base64
import re

def extract_fb_permalink(fb_base64_id, group_id="838402552906457"):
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

---

## 3. Date & Timestamp Parsing

Dynamic JSON payloads often store creation times as UNIX epoch timestamps in seconds (e.g., `creation_time: 1782921968`).
- Locate keys like `creation_time`, `timestamp`, `created_time`, or `publish_time`.
- Convert the integer timestamp to a human-readable ISO or localized date:
  ```python
  import datetime
  dt = datetime.datetime.fromtimestamp(int(timestamp))
  date_str = dt.strftime("%Y-%m-%d")
  ```

---

## 4. Smarter Verification: Human-Agent Hybrid Processing

Scripts can extract raw texts, but complex filtering criteria (e.g., finding rent, security deposit, setup cost, and specific amenities from freeform text descriptions) are best verified by the agent itself:
1. **Raw Text Dump**: Write a simple Python script to parse all unique captured API JSON responses and output a formatted text file (e.g., `scraped_posts_raw.txt`) containing the date, link, and full text of each post.
2. **Manual Review**: Read the formatted text file (using `view_file` tool ranges) and use high-level reasoning to filter, categorize, and cross-verify the listings.
3. **Draft the Report**: Compile the verified listings into a polished, structured markdown artifact.
