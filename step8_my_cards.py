"""Step 8: your NBA cards with their edition bonus and Arcade stars.

Needs the session token saved by sorare_login.py (run that yourself first).
Output: data/raw/my_cards.parquet  (one row per card)
"""
import json
import sys
from datetime import datetime, timezone

import keyring
import pandas as pd
import requests

from common import log
from config import RAW, SORARE_URL
from sorare_login import SERVICE
from step5_sorare_schema import get_key

GALLERY_QUERY = """
query MyNBACards($after: String) {
  currentUser {
    slug
    cards(first: 100, after: $after, sport: NBA) {
      totalCount
      nodes {
        ... on NBACard {
          slug
          rarityTyped
          anyPlayer { slug displayName gameplayTierStars(gameMode: SET) }
          skinEdition { bonus variantName skinName }
        }
      }
      pageInfo { endCursor hasNextPage }
    }
  }
}"""


def main():
    saved = keyring.get_password(SERVICE, "jwt")
    if not saved:
        sys.exit("No Sorare session found: run  python sorare_login.py  first.")
    jwt = json.loads(saved)
    if datetime.fromisoformat(jwt["expiredAt"].replace("Z", "+00:00")) < datetime.now(timezone.utc):
        sys.exit("Sorare session expired: run  python sorare_login.py  again.")
    headers = {"Content-Type": "application/json", "APIKEY": get_key() or "",
               "Authorization": f"Bearer {jwt['token']}", "JWT-AUD": jwt["aud"]}

    rows, cursor = [], None
    while True:
        r = requests.post(SORARE_URL, headers=headers, timeout=60,
                          json={"query": GALLERY_QUERY, "variables": {"after": cursor}})
        body = r.json()
        if body.get("errors"):
            sys.exit("Sorare error: " + json.dumps(body["errors"])[:500])
        conn = body["data"]["currentUser"]["cards"]
        for c in conn["nodes"]:
            if not c or not c.get("anyPlayer"):
                continue
            p, ed = c["anyPlayer"], c.get("skinEdition") or {}
            rows.append({"card_slug": c["slug"], "rarity": c.get("rarityTyped"),
                         "player_slug": p["slug"], "player_name": p["displayName"],
                         "arcade_stars": p.get("gameplayTierStars"),
                         "bonus": ed.get("bonus"), "edition": ed.get("variantName") or ed.get("skinName")})
        if not conn["pageInfo"]["hasNextPage"]:
            break
        cursor = conn["pageInfo"]["endCursor"]

    df = pd.DataFrame(rows)
    df.to_parquet(RAW / "my_cards.parquet", index=False)
    log.info("saved my_cards.parquet: %d cards, %d players", len(df), df["player_slug"].nunique())
    print(df.groupby(["edition", "bonus"], dropna=False).size().to_string())


if __name__ == "__main__":
    main()
