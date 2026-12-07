"""Submit and download a ToAPIs video task without persisting the API key."""
from __future__ import annotations

import argparse
import os
import sys
import time
from pathlib import Path

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry


PROMPT = """Create a premium, photorealistic 10-second vertical (9:16) social-commerce fashion advertisement for a minimalist oversized linen-blend shirt in warm ivory, aimed at US and UK shoppers. Show an adult professional model fully dressed in the buttoned shirt and neutral trousers throughout, with no nudity, lingerie, or body-focused framing. Scene 1 (0-3s): the model stands by a bright apartment window and adjusts the collar. Scene 2 (3-6s): smooth handheld close-ups of the breathable weave, relaxed collar, clean stitching, and natural fabric drape. Scene 3 (6-8s): the fully dressed model walks on a golden-hour sidewalk with a confident, friendly smile; fabric moves naturally in a light breeze. Scene 4 (8-10s): crisp product beauty shot of the folded shirt on a neutral stone background with a subtle camera push-in. Premium direct-to-consumer brand aesthetic, natural warm daylight, subtle film grain, accurate fabric physics, restrained beige and charcoal palette, elegant camera motion, shallow depth of field, highly realistic commercial photography. No logos, no watermark, no extra fingers, no distorted hands, no unreadable text, no exaggerated beauty retouching. Leave clean negative space in the lower third for captions added in post. The result should feel trustworthy, desirable, and make viewers want to tap Shop now."""


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--output", default="output/toapis_linen_shirt_ad.mp4")
    p.add_argument("--model", default="veo3.1-quality")
    p.add_argument("--max-wait", type=int, default=900)
    p.add_argument("--duration", type=int, default=None)
    p.add_argument("--resolution", default="720p")
    args = p.parse_args()
    key = os.environ.get("TOAPIS_API_KEY")
    if not key:
        print("TOAPIS_API_KEY is not set", file=sys.stderr)
        return 2
    base = os.environ.get("TOAPIS_BASE_URL", "https://toapis.xyz").rstrip("/")
    session = requests.Session()
    session.mount("https://", HTTPAdapter(max_retries=Retry(total=6, backoff_factor=1.5, status_forcelist=[429, 500, 502, 503, 504], allowed_methods=["GET", "POST"])))
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    duration = args.duration if args.duration is not None else (4 if args.model.startswith("sora-2") else 8)
    payload = {"model": args.model, "prompt": PROMPT, "duration": duration, "aspect_ratio": "9:16"}
    if args.model.startswith("grok-video"):
        payload["resolution"] = args.resolution
    elif args.model.startswith("seedance") or args.model.startswith("doubao-seedance"):
        payload.update({"resolution": args.resolution, "generate_audio": True})
    elif args.model.startswith("kling"):
        payload.update({"mode": "pro", "audio": True, "metadata": {"negative_prompt": "cartoon, CGI, distorted hands, unreadable text, logos, watermark", "watermark": False}})
    else:
        payload["metadata"] = {"resolution": "1080p", "enable_gif": False}
    r = session.post(f"{base}/v1/videos/generations", headers=headers, json=payload, timeout=60)
    if r.status_code >= 400:
        print(f"submit failed ({r.status_code}): {r.text}", file=sys.stderr)
        return 1
    task = r.json()
    task_id = task.get("id")
    if not task_id:
        print(f"unexpected response: {task}", file=sys.stderr)
        return 1
    print(f"task_id={task_id} status={task.get('status')}", flush=True)
    deadline = time.time() + args.max_wait
    result = task
    while time.time() < deadline:
        time.sleep(10)
        sr = session.get(f"{base}/v1/videos/generations/{task_id}", headers={"Authorization": f"Bearer {key}"}, timeout=60)
        if sr.status_code >= 400:
            print(f"status failed ({sr.status_code}): {sr.text}", file=sys.stderr)
            return 1
        result = sr.json()
        print(f"status={result.get('status')} progress={result.get('progress', 0)}", flush=True)
        if result.get("status") == "completed":
            break
        if result.get("status") == "failed":
            print(f"generation failed: {result.get('error', result)}", file=sys.stderr)
            return 1
    else:
        print("timed out waiting for task", file=sys.stderr)
        return 1
    try:
        url = result["result"]["data"][0]["url"]
    except (KeyError, IndexError, TypeError):
        print(f"completed but no video URL: {result}", file=sys.stderr)
        return 1
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    vr = requests.get(url, timeout=180)
    vr.raise_for_status()
    out.write_bytes(vr.content)
    print(f"downloaded={out.resolve()} bytes={len(vr.content)}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
