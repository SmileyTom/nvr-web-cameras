FROM node:24-alpine

RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY server.mjs ./server.mjs
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
