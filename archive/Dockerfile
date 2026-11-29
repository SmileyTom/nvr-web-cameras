FROM node:24-alpine

RUN apk add --no-cache ffmpeg && mkdir -p /cache && chown node:node /cache
WORKDIR /app
COPY --chmod=644 server.mjs analysis.mjs ./
USER node
VOLUME /cache
EXPOSE 3000
CMD ["node", "server.mjs"]
