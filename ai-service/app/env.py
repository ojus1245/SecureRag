"""Environment helpers shared by the AI service."""
import os


def is_production() -> bool:
    """True on Render (RENDER is set there) or when APP_ENV=production."""
    return bool(os.getenv("RENDER")) or os.getenv("APP_ENV", "").strip().lower() == "production"
