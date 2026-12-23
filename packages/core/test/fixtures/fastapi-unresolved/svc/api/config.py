from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    ADMIN_PREFIX: str


settings = Settings()
