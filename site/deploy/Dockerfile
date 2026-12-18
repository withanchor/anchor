# The site as one image: built with Node, served by Caddy on port 8080.
# Build from the repository's root (a clean export of it is enough):
#   docker build -f site/deploy/Dockerfile -t anchor-site .
FROM node:22-slim AS build
WORKDIR /repo
# The only file the build reads outside site/: the version it shows.
COPY packages/cli/package.json packages/cli/package.json
COPY site/package.json site/package-lock.json site/
RUN cd site && npm ci
COPY site site
RUN cd site && npm run build

FROM caddy:2-alpine
COPY site/deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/site/dist /srv
EXPOSE 8080
