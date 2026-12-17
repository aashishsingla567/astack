import json
import os
import re
import base64
import datetime
import glob

def extract_permalink_id(fb_id):
    try:
        # Base64 padding
        missing_padding = len(fb_id) % 4
        if missing_padding:
            fb_id += '=' * (4 - missing_padding)
        decoded = base64.b64decode(fb_id).decode('utf-8', errors='ignore')
        
        # Look for group post permalink pattern (e.g. VK:<post_id>)
        match = re.search(r'VK:(\d+)', decoded)
        if match:
            return match.group(1)
        
        # Fallback to any 15-18 digit numeric ID
        match_any = re.findall(r'\b\d{15,18}\b', decoded)
        if match_any:
            return match_any[-1]
    except Exception:
        pass
    return None

def extract_posts_from_json(data, group_id):
    posts = []
    seen = set()
    
    def recurse(obj, parent_creation_time=None):
        nonlocal posts, seen
        if isinstance(obj, dict):
            creation_time = obj.get("creation_time", parent_creation_time)
            
            # Check for messages with text
            if "message" in obj and isinstance(obj["message"], dict) and "text" in obj["message"]:
                text = obj["message"]["text"]
                if isinstance(text, str) and text.strip():
                    cleaned = text.strip()
                    if cleaned not in seen:
                        seen.add(cleaned)
                        post_id = obj.get("id", "N/A")
                        numeric_id = extract_permalink_id(post_id) if post_id != "N/A" else None
                        
                        if numeric_id:
                            link = f"https://www.facebook.com/groups/{group_id}/posts/{numeric_id}/"
                        else:
                            link = obj.get("url", "N/A")
                            if "facebook.com" not in link and link.startswith("/"):
                                link = "https://www.facebook.com" + link
                                
                        date_str = "N/A"
                        if creation_time:
                            try:
                                dt = datetime.datetime.fromtimestamp(int(creation_time))
                                date_str = dt.strftime("%Y-%m-%d")
                            except Exception:
                                pass
                                
                        posts.append({
                            "text": cleaned,
                            "link": link,
                            "date": date_str,
                            "raw_date": creation_time
                        })
            
            # Recurse deep into nested keys
            for k, v in obj.items():
                recurse(v, creation_time)
        elif isinstance(obj, list):
            for item in obj:
                recurse(item, parent_creation_time)
                
    recurse(data)
    return posts

def parse_all_captured_responses(input_dir, output_txt_path, group_id):
    patterns = [
        os.path.join(input_dir, "captured_graphql_*.json"),
        os.path.join(input_dir, "req_*.network-response")
    ]
    
    filepaths = []
    for pattern in patterns:
        filepaths.extend(glob.glob(pattern))
        
    print(f"Found {len(filepaths)} files to parse.")
    
    all_posts = []
    for filepath in filepaths:
        try:
            with open(filepath, "r", encoding="utf-8") as f:
                content = f.read()
            lines = content.strip().split("\n")
            for line in lines:
                if not line.strip():
                    continue
                try:
                    data = json.loads(line)
                    posts = extract_posts_from_json(data, group_id)
                    all_posts.extend(posts)
                except Exception:
                    pass
        except Exception as e:
            print(f"Error reading {filepath}: {e}")
            
    # Deduplicate posts
    unique_posts = []
    seen = set()
    for p in all_posts:
        if p["text"] not in seen:
            seen.add(p["text"])
            unique_posts.append(p)
            
    # Sort posts by date descending
    def get_raw_date(p):
        return p["raw_date"] if p["raw_date"] is not None else 0
    unique_posts.sort(key=get_raw_date, reverse=True)
    
    # Dump to output file
    with open(output_txt_path, "w", encoding="utf-8") as f:
        for idx, p in enumerate(unique_posts):
            f.write(f"=== POST #{idx+1} ===\n")
            f.write(f"DATE: {p['date']}\n")
            f.write(f"LINK: {p['link']}\n")
            f.write(f"TEXT:\n{p['text']}\n")
            f.write("-" * 50 + "\n\n")
            
    print(f"Successfully processed {len(unique_posts)} unique posts and saved to {output_txt_path}")

if __name__ == "__main__":
    # Example usage:
    # parse_all_captured_responses("./scratch/fb_scraper", "./scratch/fb_scraper/scraped_posts_raw.txt", "<group_id>")
    pass
