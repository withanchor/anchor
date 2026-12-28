# Anchor's test seller as one image: the small API and the seller in front of
# it, in one process. Test money only.
#
# Built from the repository, at the commit that is checked out, and not from
# the packages on npm: the example imports the workspace packages, and this
# branch is ahead of what is published. The build context is the repository
# root (see compose.yml).
#
# Node runs the TypeScript as it is, so nothing is compiled. The image holds
# no setting of the owner's: the two receiving addresses come from the
# server's own `.env`, at run time.

FROM node:22-slim

WORKDIR /app

# The lockfile first, with every workspace's package.json, so that the
# install is redone only when a dependency changes.
COPY package.json package-lock.json ./
COPY packages ./packages

# What runs, and nothing a test or a build needs. No package's install
# script is run.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY examples/test-seller/api.ts examples/test-seller/seller.ts examples/test-seller/main.ts ./examples/test-seller/

# The seller file, both sales ledgers, the kept answers and the secret that
# binds MPP challenges live here, on a volume: a restart loses no sale.
RUN mkdir -p /data && chown 10001:10001 /data

# Not root, and not `node`, which is number 1000: the container sees the
# server's process ids (compose.yml), and 1000 is often a person there.
USER 10001:10001

ENV TEST_SELLER_DATA=/data TEST_SELLER_HOST=0.0.0.0 TEST_SELLER_PORT=4021
VOLUME /data
EXPOSE 4021

CMD ["node", "examples/test-seller/main.ts"]
