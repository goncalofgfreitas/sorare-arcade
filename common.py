"""Small helpers: retries and logging."""
import logging
import time

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("sorare_nba")


def retry(fn, tries=5, wait=5.0, what="request"):
    """Call fn() and retry with growing waits. stats.nba.com often times out."""
    for attempt in range(1, tries + 1):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001
            if attempt == tries:
                raise
            log.warning("%s failed (%s), attempt %d/%d, retrying in %.0fs",
                        what, type(e).__name__, attempt, tries, wait * attempt)
            time.sleep(wait * attempt)


def season_slug(season_type: str) -> str:
    return season_type.lower().replace(" ", "_")
