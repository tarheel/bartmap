# The proxy image. Cloud Run runs it; one worker so every request shares the cache and the
# memory of stops trains have left.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/venv
COPY --from=ghcr.io/astral-sh/uv:0.11 /uv /usr/local/bin/uv

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY bartmap ./bartmap
ENV PATH="/venv/bin:$PATH" PORT=8080
RUN useradd --system app
USER app
CMD exec gunicorn bartmap.app:application --bind :$PORT --workers 1 --threads 8 --timeout 60
