FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./
ENV PORT=8787 HOST=0.0.0.0 ROOMCHAT_DATA=/data/roomchat-data.json
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s \
  CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null 2>&1 || exit 1
CMD ["node", "server.mjs"]
