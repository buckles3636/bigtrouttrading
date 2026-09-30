FROM bigtrout-api:latest
USER root
RUN npx playwright install --with-deps chromium
