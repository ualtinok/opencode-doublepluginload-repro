FROM node:24-bookworm-slim

ARG OPENCODE_VERSION=1.14.48

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates coreutils \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g "opencode-ai@${OPENCODE_VERSION}" \
  && opencode --version

WORKDIR /repro
COPY package.json README.md ./
COPY src ./src

RUN mkdir -p /root/.config/opencode /work/project \
  && printf '%s\n' \
    '{' \
    '  "plugin": [' \
    '    "file:///repro"' \
    '  ]' \
    '}' \
    > /root/.config/opencode/opencode.jsonc

COPY reproduce-double-load.sh /usr/local/bin/reproduce-double-load
RUN chmod +x /usr/local/bin/reproduce-double-load

ENV OPENCODE_DISABLE_AUTOUPDATE=1 \
  OPENCODE_DISABLE_PROJECT_CONFIG=1 \
  TERM=xterm-256color

CMD ["reproduce-double-load"]
